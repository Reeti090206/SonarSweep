import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowStreamEvent,
  type JsonObject
} from "@future-agi/omega-core";
import { runFixPlanner } from "../agents/fix-planner.js";
import { runSonarScout, type OmegaRunFn } from "../agents/sonar-scout.js";
import {
  runTirionWorker,
  type TestCommandRunner,
  type TirionExecutor
} from "../agents/tirion-worker.js";
import type { SonarSweepConfig } from "../config.js";
import type { GitRunner } from "../integrations/git.js";
import { generateMorningReport } from "../reports/morning-report.js";
import { RunLogger } from "../storage/run-logger.js";
import { NightShiftStateStore } from "../storage/state-store.js";
import type { FixPlan, IssueOutcomeRecord, PrioritizedIssue, SonarIssue } from "../types.js";

export interface NightShiftRunOptions {
  readonly config: SonarSweepConfig;
  readonly maxIterations?: number;
  readonly maxModelCalls?: number;
  readonly humanApprovalHandler?: (plan: FixPlan, issue: PrioritizedIssue) => Promise<boolean>;
  readonly fetchIssues?: () => Promise<SonarIssue[]>;
  readonly runModel?: OmegaRunFn;
  readonly gitRunner?: GitRunner;
  readonly tirionExecutor?: TirionExecutor;
  readonly testRunner?: TestCommandRunner;
}

export interface NightShiftRunSummary {
  readonly sessionId: string;
  readonly taskIds: readonly string[];
  readonly outcomes: readonly IssueOutcomeRecord[];
  readonly reportPath: string;
  readonly logFilePath: string;
  readonly stoppedReason: "completed" | "iteration_limit" | "model_budget" | "session_expired";
}

/**
 * Coordinates Sonar Scout, Fix Planner, and Tirion Worker inside an Omega
 * checkpointed AgentWorkflowRunner for crash-safe Night Shift execution.
 */
export async function runNightShift(options: NightShiftRunOptions): Promise<NightShiftRunSummary> {
  const { config } = options;
  if (!process.env.OMEGA_STORE_KEY) {
    mkdirSync(config.storageDir, { recursive: true });
    const keyFile = path.join(config.storageDir, "omega-store.key");
    if (existsSync(keyFile)) {
      process.env.OMEGA_STORE_KEY = readFileSync(keyFile, "utf8").trim();
    } else {
      const generated = randomBytes(32).toString("base64");
      writeFileSync(keyFile, generated, "utf8");
      process.env.OMEGA_STORE_KEY = generated;
    }
  }
  const store = new NightShiftStateStore(config.storageDir);
  const state = store.loadOrCreateSession(config.sessionDurationMs);
  const logger = new RunLogger(config.runsDir, state.sessionId, config);

  logger.info("orchestrator", `Started Night Shift session ${state.sessionId}`, {
    expiresAt: state.expiresAt,
    targetRepo: config.targetRepo
  });

  const maxIterations = options.maxIterations ?? config.maxIssuesPerCycle;
  const maxModelCalls = options.maxModelCalls ?? maxIterations * 2 + 2;
  let modelCallsUsed = 0;

  const trackedRunModel: OmegaRunFn | undefined = options.runModel
    ? async (agentDef, prompt) => {
        if (modelCallsUsed >= maxModelCalls) {
          throw new Error(`Model call budget exceeded (${maxModelCalls}).`);
        }
        modelCallsUsed += 1;
        return options.runModel!(agentDef, prompt);
      }
    : undefined;

  const processedKeys = new Set(Object.keys(state.processedIssues));
  const scoutReport = await runSonarScout({
    model: config.model,
    sonarQubeUrl: config.sonarQubeUrl,
    sonarQubeToken: config.sonarQubeToken,
    sonarQubeProjectKey: config.sonarQubeProjectKey,
    sonarQubeOrganization: config.sonarQubeOrganization,
    processedIssueKeys: processedKeys,
    fetchIssues: options.fetchIssues,
    runModel: trackedRunModel
  });

  logger.info("scout", scoutReport.summary, {
    totalFetched: scoutReport.totalFetched,
    prioritizedCount: scoutReport.prioritizedIssues.length,
    duplicateCount: scoutReport.duplicateKeys.length
  });

  const outcomes: IssueOutcomeRecord[] = [];
  const taskIds: string[] = [];
  let stoppedReason: NightShiftRunSummary["stoppedReason"] = "completed";

  for (const issue of scoutReport.prioritizedIssues) {
    if (Date.now() >= new Date(state.expiresAt).getTime()) {
      stoppedReason = "session_expired";
      logger.warn("orchestrator", "6-hour session window expired; stopping cleanly.");
      break;
    }
    if (outcomes.length >= maxIterations) {
      stoppedReason = "iteration_limit";
      logger.info("orchestrator", `Reached iteration limit (${maxIterations}).`);
      break;
    }
    if (modelCallsUsed >= maxModelCalls) {
      stoppedReason = "model_budget";
      logger.warn("orchestrator", `Reached model call budget (${maxModelCalls}).`);
      break;
    }
    if (store.hasProcessedIssue(issue.key)) {
      logger.info("orchestrator", `Skipping already-processed issue ${issue.key}`);
      continue;
    }

    const taskId = `task-${state.sessionId}-${issue.key}`;
    taskIds.push(taskId);
    logger.info("orchestrator", `Starting task ${taskId} for ${issue.key}`);

    try {
      const outcome = await runIssueWorkflow({
        taskId,
        issue,
        config,
        store,
        logger,
        runModel: trackedRunModel,
        humanApprovalHandler: options.humanApprovalHandler,
        gitRunner: options.gitRunner,
        tirionExecutor: options.tirionExecutor,
        testRunner: options.testRunner
      });
      outcomes.push(outcome);
      store.recordIssueOutcome(outcome);
      logger.info("orchestrator", `Completed task ${taskId} with status=${outcome.status}`, {
        issueKey: outcome.issueKey,
        branchName: outcome.branchName
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const failedOutcome: IssueOutcomeRecord = {
        issueKey: issue.key,
        category: issue.category,
        severity: issue.severity,
        filePath: issue.filePath,
        status: "failed",
        reason,
        processedAt: new Date().toISOString()
      };
      outcomes.push(failedOutcome);
      store.recordIssueOutcome(failedOutcome);
      logger.error("orchestrator", `Task ${taskId} failed without crashing session: ${reason}`);
    }
  }

  const finalState = store.loadState() ?? state;
  const reportPath = generateMorningReport({
    state: finalState,
    reportsDir: config.reportsDir,
    logFilePath: logger.logFilePath,
    scoutSummary: scoutReport.summary,
    processedThisRun: outcomes
  });

  logger.info("report", `Morning report written to ${reportPath}`);

  return {
    sessionId: finalState.sessionId,
    taskIds,
    outcomes,
    reportPath,
    logFilePath: logger.logFilePath,
    stoppedReason
  };
}

interface IssueWorkflowParams {
  readonly taskId: string;
  readonly issue: PrioritizedIssue;
  readonly config: SonarSweepConfig;
  readonly store: NightShiftStateStore;
  readonly logger: RunLogger;
  readonly runModel?: OmegaRunFn;
  readonly humanApprovalHandler?: (plan: FixPlan, issue: PrioritizedIssue) => Promise<boolean>;
  readonly gitRunner?: GitRunner;
  readonly tirionExecutor?: TirionExecutor;
  readonly testRunner?: TestCommandRunner;
}

async function runIssueWorkflow(params: IssueWorkflowParams): Promise<IssueOutcomeRecord> {
  const { taskId, issue, config, store, logger } = params;

  const planFixTool = tool({
    name: "plan_fix",
    description: "Runs Fix Planner on the prioritized issue.",
    inputSchema: {
      type: "object",
      properties: { issueKey: { type: "string" } },
      required: ["issueKey"]
    },
    execute: async () => {
      const plan = await runFixPlanner(issue, {
        model: config.model,
        targetRepo: config.targetRepo,
        runModel: params.runModel
      });
      return plan as unknown as JsonObject;
    }
  });

  const executeFixTool = tool({
    name: "execute_fix",
    description: "Evaluates approval gate and runs Tirion Worker on a separate Git branch.",
    inputSchema: {
      type: "object",
      properties: {
        issueKey: { type: "string" },
        approved: { type: "boolean" },
        requiresHumanApproval: { type: "boolean" },
        riskLevel: { type: "string" },
        rejectionReason: { type: "string" },
        summary: { type: "string" },
        rootCause: { type: "string" },
        targetFiles: { type: "array" },
        steps: { type: "array" },
        testCommand: { type: "string" }
      },
      required: ["issueKey"],
      additionalProperties: true
    },
    execute: async (input) => {
      const resolvedPlan = input as unknown as FixPlan;

      let humanApproved = false;
      if (!resolvedPlan.approved && resolvedPlan.requiresHumanApproval && params.humanApprovalHandler) {
        humanApproved = await params.humanApprovalHandler(resolvedPlan, issue);
      }

      if (!resolvedPlan.approved && !(resolvedPlan.requiresHumanApproval && humanApproved)) {
        const rejected: IssueOutcomeRecord = {
          issueKey: issue.key,
          category: issue.category,
          severity: issue.severity,
          filePath: issue.filePath,
          status: "rejected",
          reason:
            resolvedPlan.rejectionReason ||
            (resolvedPlan.requiresHumanApproval
              ? "Requires human approval before execution."
              : "Plan was not approved."),
          processedAt: new Date().toISOString()
        };
        return rejected as unknown as JsonObject;
      }

      const workerResult = await runTirionWorker(resolvedPlan, {
        targetRepo: config.targetRepo,
        baseBranch: config.baseBranch,
        tirionBin: config.tirionBin,
        timeoutSeconds: config.tirionTimeoutSeconds,
        subagentSessionsFilePath: store.subagentSessionsFilePath,
        humanApproved,
        gitRunner: params.gitRunner,
        tirionExecutor: params.tirionExecutor,
        testRunner: params.testRunner
      });

      const outcome: IssueOutcomeRecord = {
        issueKey: issue.key,
        category: issue.category,
        severity: issue.severity,
        filePath: issue.filePath,
        status: workerResult.status === "fixed" ? "fixed" : workerResult.status === "skipped" ? "rejected" : "failed",
        branchName: workerResult.branchName,
        testsPassed: workerResult.testsPassed,
        reason: workerResult.error ? `${workerResult.summary} (${workerResult.error})` : workerResult.summary,
        processedAt: new Date().toISOString()
      };
      return outcome as unknown as JsonObject;
    }
  });

  const workflow = defineWorkflow({
    id: `sonarsweep-${issue.key.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`,
    name: `SonarSweep Issue ${issue.key}`,
    steps: [
      inputStep("start"),
      toolStep("plan_fix", planFixTool, { input: { issueKey: issue.key } }),
      toolStep("execute_fix", executeFixTool, { inputFrom: "nodes.plan_fix.content" }),
      outputStep("result", { inputFrom: "nodes.execute_fix.content" })
    ]
  });

  store.setActiveWorkflowRunId(taskId);

  const app = createOmega({
    tools: [...workflow.tools],
    journal: false
  });
  const checkpointer = createWorkflowCheckpointer({
    store: store.workflowRunStore
  });

  const runOutput = await app.runWorkflow(
    workflow,
    { taskId, issueKey: issue.key },
    {
      threadId: taskId,
      checkpointer,
      onEvent: (event: AgentWorkflowStreamEvent) => {
        logger.info("omega-workflow", event.kind, {
          taskId,
          issueKey: issue.key,
          workflowId: event.workflowId
        });
      }
    }
  );

  if (runOutput.status !== "succeeded") {
    const failedStep = runOutput.steps.find((s) => s.status === "failed");
    const stepErr = failedStep ? JSON.stringify(failedStep) : "";
    throw new Error(`Omega workflow ended with status=${runOutput.status} ${stepErr}`);
  }

  return runOutput.output as unknown as IssueOutcomeRecord;
}
