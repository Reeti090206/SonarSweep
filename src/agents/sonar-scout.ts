import { agent, runAgent, type DefineAgentOptions } from "@future-agi/omega-sdk";
import { fetchSonarQubeIssues } from "../integrations/sonarqube.js";
import { withExponentialBackoff } from "../utils/retry.js";
import { stripMarkdownCodeFence } from "../utils/text.js";
import type { IssueCategory, IssueSeverity, PrioritizedIssue, SonarIssue } from "../types.js";

export type OmegaRunFn = (agentDef: ReturnType<typeof agent>, prompt: string) => Promise<string>;

export interface ModelCallOptions {
  readonly fallbackModel?: string;
  readonly firstByteTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly onEvent?: (event: {
    readonly level: "info" | "warn" | "error";
    readonly message: string;
    readonly error?: string;
  }) => void;
}

export function createResilientOmegaRunFn(options: ModelCallOptions = {}): OmegaRunFn {
  return async (agentDef, prompt) => {
    const firstByteMs = options.firstByteTimeoutMs ?? 180_000;
    if (!process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS) {
      process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = String(firstByteMs);
    }

    const invokeModel = async (targetAgent: ReturnType<typeof agent>) => {
      return withExponentialBackoff(
        async () => {
          const result = await runAgent(targetAgent, prompt);
          return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
        },
        {
          maxRetries: options.maxRetries ?? 2,
          baseDelayMs: options.baseDelayMs ?? 2000,
          maxDelayMs: 15_000,
          onRetry: (attempt, delayMs, err) => {
            options.onEvent?.({
              level: "warn",
              message: `Model ${targetAgent.spec.model} retry ${attempt} after ${delayMs}ms`,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      );
    };

    try {
      const text = await invokeModel(agentDef);
      options.onEvent?.({
        level: "info",
        message: `Model ${agentDef.spec.model} responded successfully (${text.length} chars).`
      });
      return text;
    } catch (primaryError) {
      const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
      options.onEvent?.({
        level: "error",
        message: `Primary model ${agentDef.spec.model} failed after retries`,
        error: primaryMsg
      });

      const fallback = options.fallbackModel;
      if (fallback && fallback !== agentDef.spec.model) {
        options.onEvent?.({
          level: "warn",
          message: `Switching to fallback model ${fallback}`
        });
        const fallbackAgent = agent({
          name: agentDef.spec.name,
          instructions: agentDef.spec.instructions,
          model: fallback
        });
        const text = await invokeModel(fallbackAgent);
        options.onEvent?.({
          level: "info",
          message: `Fallback model ${fallback} responded successfully (${text.length} chars).`
        });
        return text;
      }

      throw primaryError;
    }
  };
}

export const defaultOmegaRunFn: OmegaRunFn = createResilientOmegaRunFn();

export interface SonarScoutOptions {
  readonly model: string;
  readonly sonarQubeUrl: string;
  readonly sonarQubeToken?: string;
  readonly sonarQubeProjectKey?: string;
  readonly sonarQubeOrganization?: string;
  readonly processedIssueKeys?: ReadonlySet<string>;
  readonly runModel?: OmegaRunFn;
  readonly fetchIssues?: () => Promise<SonarIssue[]>;
}

export interface SonarScoutReport {
  readonly generatedAt: string;
  readonly totalFetched: number;
  readonly countsByCategory: Record<IssueCategory, number>;
  readonly duplicateKeys: readonly string[];
  readonly prioritizedIssues: readonly PrioritizedIssue[];
  readonly summary: string;
}

const SEVERITY_WEIGHT: Record<IssueSeverity, number> = {
  BLOCKER: 100,
  CRITICAL: 80,
  MAJOR: 50,
  MINOR: 20,
  INFO: 5
};

const CATEGORY_WEIGHT: Record<IssueCategory, number> = {
  VULNERABILITY: 30,
  BUG: 20,
  CODE_SMELL: 10
};

export function createSonarScoutAgent(model: string) {
  const options: DefineAgentOptions = {
    name: "Sonar Scout",
    model,
    instructions: `
      You are Sonar Scout, an autonomous code-quality triage specialist.
      You receive SonarQube issues (BUG, VULNERABILITY, CODE_SMELL) and must:
      1. Prioritize them by security/reliability impact.
      2. Provide a concise rationale for each issue.
      3. Return ONLY valid JSON with shape:
      {
        "summary": "short overview",
        "rationales": { "<issueKey>": "one-sentence rationale" }
      }
      Never invent issues that were not provided.
    `
  };
  return agent(options);
}

/**
 * Deterministic categorization, deduplication, and base priority scoring.
 */
export function triageAndDeduplicateIssues(
  issues: readonly SonarIssue[],
  processedIssueKeys: ReadonlySet<string> = new Set()
): {
  uniqueIssues: PrioritizedIssue[];
  duplicateKeys: string[];
  countsByCategory: Record<IssueCategory, number>;
} {
  const countsByCategory: Record<IssueCategory, number> = {
    BUG: 0,
    VULNERABILITY: 0,
    CODE_SMELL: 0
  };

  const seenSignatures = new Set<string>();
  const duplicateKeys: string[] = [];
  const uniqueIssues: PrioritizedIssue[] = [];

  for (const issue of issues) {
    countsByCategory[issue.category] += 1;

    const signature = `${issue.rule}::${issue.filePath}::${issue.line ?? 0}`;
    if (processedIssueKeys.has(issue.key) || seenSignatures.has(signature)) {
      duplicateKeys.push(issue.key);
      continue;
    }

    seenSignatures.add(signature);
    const priorityScore = SEVERITY_WEIGHT[issue.severity] + CATEGORY_WEIGHT[issue.category];
    uniqueIssues.push({
      ...issue,
      priorityScore,
      scoutRationale: `${issue.severity} ${issue.category} in ${issue.filePath}: ${issue.message}`
    });
  }

  uniqueIssues.sort((a, b) => b.priorityScore - a.priorityScore);
  return { uniqueIssues, duplicateKeys, countsByCategory };
}

function parseScoutJson(raw: string): { summary?: string; rationales?: Record<string, string> } | undefined {
  const cleaned = stripMarkdownCodeFence(raw);
  try {
    return JSON.parse(cleaned) as { summary?: string; rationales?: Record<string, string> };
  } catch {
    return undefined;
  }
}

/**
 * Runs Agent 1 (Sonar Scout) to retrieve, categorize, deduplicate, and prioritize SonarQube issues.
 */
export async function runSonarScout(options: SonarScoutOptions): Promise<SonarScoutReport> {
  const rawIssues = options.fetchIssues
    ? await options.fetchIssues()
    : await fetchSonarQubeIssues({
        baseUrl: options.sonarQubeUrl,
        token: options.sonarQubeToken,
        projectKey: options.sonarQubeProjectKey,
        organization: options.sonarQubeOrganization
      });

  const { uniqueIssues, duplicateKeys, countsByCategory } = triageAndDeduplicateIssues(
    rawIssues,
    options.processedIssueKeys
  );

  if (uniqueIssues.length === 0) {
    return {
      generatedAt: new Date().toISOString(),
      totalFetched: rawIssues.length,
      countsByCategory,
      duplicateKeys,
      prioritizedIssues: [],
      summary: "No new actionable SonarQube issues found."
    };
  }

  const scoutAgent = createSonarScoutAgent(options.model);
  const runModel = options.runModel ?? defaultOmegaRunFn;

  const prompt = [
    "Analyze and prioritize these deduplicated SonarQube issues. Return ONLY valid JSON.",
    JSON.stringify(
      uniqueIssues.map((i) => ({
        key: i.key,
        category: i.category,
        severity: i.severity,
        rule: i.rule,
        filePath: i.filePath,
        line: i.line,
        message: i.message,
        priorityScore: i.priorityScore
      })),
      null,
      2
    )
  ].join("\n\n");

  const rawResponse = await runModel(scoutAgent, prompt);
  const parsed = parseScoutJson(rawResponse);

  const enrichedIssues: PrioritizedIssue[] = uniqueIssues.map((issue) => ({
    ...issue,
    scoutRationale: parsed?.rationales?.[issue.key] || issue.scoutRationale
  }));

  return {
    generatedAt: new Date().toISOString(),
    totalFetched: rawIssues.length,
    countsByCategory,
    duplicateKeys,
    prioritizedIssues: enrichedIssues,
    summary:
      parsed?.summary ||
      `Triaged ${enrichedIssues.length} unique issues (${duplicateKeys.length} duplicates skipped).`
  };
}
