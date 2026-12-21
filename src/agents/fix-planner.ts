import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { agent, type DefineAgentOptions } from "@future-agi/omega-sdk";
import { stripMarkdownCodeFence } from "../utils/text.js";
import { defaultOmegaRunFn, type OmegaRunFn } from "./sonar-scout.js";
import type { FixPlan, PrioritizedIssue, RiskLevel } from "../types.js";

export interface FixPlannerOptions {
  readonly model: string;
  readonly targetRepo: string;
  readonly runModel?: OmegaRunFn;
}

const FORBIDDEN_PATH_PATTERNS = [
  /^\.env($|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /secret/i,
  /credential/i,
  /\.git[\\/]/i
];

export function isSensitiveOrUnsafePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  if (normalized.startsWith("..") || path.isAbsolute(relativePath)) {
    return true;
  }
  return FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function createFixPlannerAgent(model: string) {
  const options: DefineAgentOptions = {
    name: "Fix Planner",
    model,
    instructions: `
      You are Fix Planner, a senior software engineer who designs safe, minimal fixes.
      Given a SonarQube issue and the source file contents:
      1. Identify the root cause.
      2. Propose a minimal, safe fix plan with concrete steps.
      3. Assess riskLevel as "low", "medium", or "high".
      4. Set "safeToAutomate" to false if the fix is uncertain, architectural, or touches security-critical logic.
      Return ONLY valid JSON:
      {
        "rootCause": "...",
        "summary": "...",
        "riskLevel": "low" | "medium" | "high",
        "safeToAutomate": true | false,
        "rejectionReason": "optional reason if unsafe",
        "steps": ["step 1", "step 2"],
        "testCommand": "npm test"
      }
    `
  };
  return agent(options);
}

interface RawPlannerJson {
  rootCause?: string;
  summary?: string;
  riskLevel?: RiskLevel;
  safeToAutomate?: boolean;
  rejectionReason?: string;
  steps?: string[];
  testCommand?: string;
}

function parsePlannerJson(raw: string): RawPlannerJson | undefined {
  const cleaned = stripMarkdownCodeFence(raw);
  try {
    return JSON.parse(cleaned) as RawPlannerJson;
  } catch {
    return undefined;
  }
}

/**
 * Runs Agent 2 (Fix Planner) on a prioritized issue:
 * - Safely reads the target file inside targetRepo
 * - Rejects unsafe or missing files
 * - Flags high-risk / security-sensitive / uncertain changes as requiring human approval
 */
export async function runFixPlanner(
  issue: PrioritizedIssue,
  options: FixPlannerOptions
): Promise<FixPlan> {
  if (isSensitiveOrUnsafePath(issue.filePath)) {
    return {
      issueKey: issue.key,
      approved: false,
      requiresHumanApproval: true,
      riskLevel: "high",
      rejectionReason: `Refused to plan changes for sensitive or unsafe path: ${issue.filePath}`,
      summary: "Rejected unsafe file path.",
      rootCause: "Target path matched sensitive file policy.",
      targetFiles: [issue.filePath],
      steps: []
    };
  }

  const repoRoot = path.resolve(options.targetRepo);
  const fullPath = path.resolve(repoRoot, issue.filePath);
  if (!fullPath.startsWith(repoRoot + path.sep) && fullPath !== repoRoot) {
    return {
      issueKey: issue.key,
      approved: false,
      requiresHumanApproval: true,
      riskLevel: "high",
      rejectionReason: `Path traversal blocked for ${issue.filePath}`,
      summary: "Rejected out-of-repo path.",
      rootCause: "Resolved file path escapes target repository.",
      targetFiles: [issue.filePath],
      steps: []
    };
  }

  if (!existsSync(fullPath)) {
    return {
      issueKey: issue.key,
      approved: false,
      requiresHumanApproval: false,
      riskLevel: "medium",
      rejectionReason: `Target file not found in repository: ${issue.filePath}`,
      summary: "Skipped missing target file.",
      rootCause: "File does not exist on disk.",
      targetFiles: [issue.filePath],
      steps: []
    };
  }

  const fileContent = readFileSync(fullPath, "utf8").slice(0, 12_000);
  const plannerAgent = createFixPlannerAgent(options.model);
  const runModel = options.runModel ?? defaultOmegaRunFn;

  const prompt = [
    `Issue Key: ${issue.key}`,
    `Category: ${issue.category} | Severity: ${issue.severity} | Rule: ${issue.rule}`,
    `Message: ${issue.message}`,
    `File: ${issue.filePath} (line ${issue.line ?? "unknown"})`,
    "",
    "Source file content:",
    "```",
    fileContent,
    "```"
  ].join("\n");

  const rawResponse = await runModel(plannerAgent, prompt);
  const parsed = parsePlannerJson(rawResponse);

  if (!parsed || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    return {
      issueKey: issue.key,
      approved: false,
      requiresHumanApproval: true,
      riskLevel: "high",
      rejectionReason: "Planner could not produce a clear, structured fix plan.",
      summary: "Uncertain fix plan; requires human review.",
      rootCause: parsed?.rootCause ?? "Unclear root cause.",
      targetFiles: [issue.filePath],
      steps: []
    };
  }

  const riskLevel: RiskLevel =
    parsed.riskLevel === "low" || parsed.riskLevel === "medium" || parsed.riskLevel === "high"
      ? parsed.riskLevel
      : "high";

  const isSecurityOrHighRisk =
    riskLevel === "high" || issue.category === "VULNERABILITY" || issue.severity === "BLOCKER";
  const safeToAutomate = parsed.safeToAutomate !== false && !isSecurityOrHighRisk;

  return {
    issueKey: issue.key,
    approved: safeToAutomate,
    requiresHumanApproval: !safeToAutomate,
    riskLevel,
    ...(parsed.rejectionReason ? { rejectionReason: parsed.rejectionReason } : {}),
    summary: parsed.summary || `Fix ${issue.rule} in ${issue.filePath}`,
    rootCause: parsed.rootCause || issue.message,
    targetFiles: [issue.filePath],
    steps: parsed.steps,
    testCommand: parsed.testCommand || "npm test"
  };
}
