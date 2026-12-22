import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowThreadState,
  type AgentWorkflowStreamEvent,
  type JsonObject
} from "@future-agi/omega-core";
import { runFixPlanner } from "../agents/fix-planner.js";
import { createResilientOmegaRunFn, runSonarScout, type OmegaRunFn } from "../agents/sonar-scout.js";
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
  readonly resume?: boolean;
  readonly keepSessionOpen?: boolean;
  readonly maxIterations?: number;
  readonly maxModelCalls?: number;
  readonly maxRetries?: number;
  readonly humanApprovalHandler?: (plan: FixPlan, issue: PrioritizedIssue) => Promise<boolean>;
  readonly fetchIssues?: () => Promise<SonarIssue[]>;
  readonly runModel?: OmegaRunFn;
  readonly gitRunner?: GitRunner;
  readonly tirionExecutor?: TirionExecutor;
  readonly testRunner?: TestCommandRunner;
}

export interface NightShiftSessionOptions extends NightShiftRunOptions {
  readonly pollIntervalMs?: number;
  readonly maxCycles?: number;
  readonly shutdownTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface NightShiftSessionSummary {
  readonly sessionId: string;
  readonly executionMode: "testing" | "competition";
  readonly configuredDurationMinutes: number | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly elapsedMs: number;
  readonly reachedSixHours: boolean;
  readonly cyclesExecuted: number;
  readonly totalOutcomes: readonly IssueOutcomeRecord[];
  readonly recoveryEvents: number;
  readonly reportPath: string;
  readonly logFilePath: string;
  readonly stoppedReason: "session_expired" | "graceful_stop" | "max_cycles";
}

export interface NightShiftRunSummary {
  readonly sessionId: string;
  readonly resumed: boolean;
  readonly taskIds: readonly string[];
  readonly outcomes: readonly IssueOutcomeRecord[];
  readonly reportPath: string;
  readonly logFilePath: string;
  readonly stoppedReason: "completed" | "already_completed" | "iteration_limit" | "model_budget" | "session_expired";
}

function ensureOmegaStoreKey(storageDir: string): void {
  if (process.env.OMEGA_STORE_KEY) {
    return;
  }
  mkdirSync(storageDir, { recursive: true });
  const keyFile = path.join(storageDir, "omega-store.key");
  if (existsSync(keyFile)) {
    process.env.OMEGA_STORE_KEY = readFileSync(keyFile, "utf8").trim();
  } else {
    const generated = randomBytes(32).toString("base64");
    writeFileSync(keyFile, generated, "utf8");
    process.env.OMEGA_STORE_KEY = generated;
  }
}

/**
 * Coordinates Sonar Scout, Fix Planner, and Tirion Worker inside an Omega
 * checkpointed workflow for crash-safe Night Shift execution and recovery.
 */
export async function runNightShift(options: NightShiftRunOptions): Promise<NightShiftRunSummary> {
  const { config } = options;
  ensureOmegaStoreKey(config.storageDir);

  const store = new NightShiftStateStore(config.storageDir);
  const existingBeforeStart = store.loadState();

  if (
    options.resume &&
    existingBeforeStart &&
    existingBeforeStart.currentStage === "completed" &&
    existingBeforeStart.pendingIssues.length === 0
  ) {
    const logger = new RunLogger(config.runsDir, existingBeforeStart.sessionId, config);
    logger.info("orchestrator", `Session ${existingBeforeStart.sessionId} is already completed; skipping restart.`, {
      agentName: "orchestrator",
      taskId: "session",
      stage: "completed",
      status: "skipped"
    });
    const reportPath = generateMorningReport({
      state: existingBeforeStart,
      reportsDir: config.reportsDir,
      logFilePath: logger.logFilePath,
      scoutSummary: "Session already completed; no pending tasks to resume.",
      processedThisRun: []
    });
    return {
      sessionId: existingBeforeStart.sessionId,
      resumed: false,
      taskIds: [],
      outcomes: [],
      reportPath,
      logFilePath: logger.logFilePath,
      stoppedReason: "already_completed"
    };
  }

  const isResuming = Boolean(options.resume && existingBeforeStart && existingBeforeStart.pendingIssues.length > 0);
  const state = store.loadOrCreateSession(config.sessionDurationMs);
  const logger = new RunLogger(config.runsDir, state.sessionId, config);

  logger.info("orchestrator", `${isResuming ? "Resuming" : "Started"} Night Shift session ${state.sessionId}`, {
    expiresAt: state.expiresAt,
    targetRepo: config.targetRepo,
    pendingCount: state.pendingIssues.length,
    completedCount: state.completedTaskIds.length
  });

  const maxIterations = options.maxIterations ?? config.maxIssuesPerCycle;
  const maxModelCalls = options.maxModelCalls ?? maxIterations * 2 + 2;
  let modelCallsUsed = 0;

  const baseRunModel =
    options.runModel ??
    createResilientOmegaRunFn({
      fallbackModel: config.fallbackModel,
      firstByteTimeoutMs: config.firstByteTimeoutMs,
      onEvent: (ev) => {
        logger.log(ev.level, "gemini-provider", ev.message, {
          agentName: "gemini-provider",
          taskId: "model-call",
          stage: "executing",
          status: ev.level === "error" ? "failed" : ev.level === "warn" ? "running" : "succeeded",
          ...(ev.error ? { error: ev.error } : {})
        });
      }
    });

  const trackedRunModel: OmegaRunFn = async (agentDef, prompt) => {
    if (modelCallsUsed >= maxModelCalls) {
      throw new Error(`Model call budget exceeded (${maxModelCalls}).`);
    }
    modelCallsUsed += 1;
    return baseRunModel(agentDef, prompt);
  };

  let issuesToProcess: readonly PrioritizedIssue[] = [];
  let scoutSummary = "Resumed pending queue from last saved checkpoint.";

  if (isResuming && state.pendingIssues.length > 0) {
    issuesToProcess = state.pendingIssues.filter((i) => !store.hasProcessedIssue(i.key));
    logger.info("orchestrator", `Recovered ${issuesToProcess.length} pending issue(s) from checkpoint.`);
  } else {
    store.setStage("scouting");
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

    scoutSummary = scoutReport.summary;
    issuesToProcess = scoutReport.prioritizedIssues;
    store.setPendingQueue(issuesToProcess);

    for (const issue of issuesToProcess) {
      store.saveAgentOutput(issue.key, { scoutRationale: issue.scoutRationale });
    }

    logger.info("scout", scoutReport.summary, {
      totalFetched: scoutReport.totalFetched,
      prioritizedCount: scoutReport.prioritizedIssues.length,
      duplicateCount: scoutReport.duplicateKeys.length
    });
  }

  const outcomes: IssueOutcomeRecord[] = [];
  const taskIds: string[] = [];
  let stoppedReason: NightShiftRunSummary["stoppedReason"] = "completed";

  for (const issue of issuesToProcess) {
    if (state.expiresAt && Date.now() >= new Date(state.expiresAt).getTime()) {
      stoppedReason = "session_expired";
      logger.warn("orchestrator", "Configured duration expired; stopping cleanly.");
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
      const maxRetries = options.maxRetries ?? config.maxRetries;
      let attempt = 0;
      let outcome: IssueOutcomeRecord | undefined;
      let lastError: unknown;

      while (attempt <= maxRetries) {
        attempt += 1;
        try {
          outcome = await runIssueWorkflow({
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
          if (outcome.status === "failed" && attempt <= maxRetries) {
            logger.warn("orchestrator", `Retrying failed task ${taskId} (attempt ${attempt}/${maxRetries})`, {
              agentName: "orchestrator",
              taskId,
              stage: "executing",
              status: "running",
              error: outcome.reason
            });
            continue;
          }
          break;
        } catch (err) {
          lastError = err;
          if (attempt <= maxRetries) {
            logger.warn("orchestrator", `Retrying task ${taskId} (attempt ${attempt}/${maxRetries})`, {
              agentName: "orchestrator",
              taskId,
              stage: "executing",
              status: "running",
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      }

      if (!outcome) {
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
      }

      outcomes.push(outcome);
      store.recordIssueOutcome(outcome, taskId);
      logger.info("orchestrator", `Completed task ${taskId} with status=${outcome.status}`, {
        agentName: "orchestrator",
        taskId,
        stage: "completed",
        status: outcome.status === "failed" ? "failed" : "succeeded",
        data: {
          issueKey: outcome.issueKey,
          branchName: outcome.branchName
        }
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
      store.recordIssueOutcome(failedOutcome, taskId);
      logger.error("orchestrator", `Task ${taskId} failed without crashing session: ${reason}`, {
        agentName: "orchestrator",
        taskId,
        stage: "executing",
        status: "failed",
        error: reason
      });
    }
  }

  store.setStage("reporting");
  const finalState = store.loadState() ?? state;
  const reportPath = generateMorningReport({
    state: finalState,
    reportsDir: config.reportsDir,
    logFilePath: logger.logFilePath,
    scoutSummary,
    processedThisRun: outcomes
  });
  if (!options.keepSessionOpen) {
    store.setStage("completed");
  }

  logger.info("report", `Morning report written to ${reportPath}`);

  return {
    sessionId: finalState.sessionId,
    resumed: isResuming,
    taskIds,
    outcomes,
    reportPath,
    logFilePath: logger.logFilePath,
    stoppedReason
  };
}

/**
 * Convenience entry point for `npm run resume` to recover an interrupted Night Shift session.
 */
export async function resumeNightShift(
  options: Omit<NightShiftRunOptions, "resume">
): Promise<NightShiftRunSummary> {
  return runNightShift({ ...options, resume: true });
}

export function getStopSignalPath(storageDir: string): string {
  return path.join(storageDir, "stop.signal");
}

export function requestNightShiftStop(storageDir: string): string {
  mkdirSync(storageDir, { recursive: true });
  const signalPath = getStopSignalPath(storageDir);
  writeFileSync(signalPath, new Date().toISOString(), "utf8");
  return signalPath;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs a continuous, scheduled Night Shift autonomous session (up to 6 hours by default)
 * with continuous issue monitoring, automatic recovery, retry policies, and graceful shutdown.
 */
export async function runNightShiftSession(
  options: NightShiftSessionOptions
): Promise<NightShiftSessionSummary> {
  const { config } = options;
  ensureOmegaStoreKey(config.storageDir);

  const stopSignalPath = getStopSignalPath(config.storageDir);
  if (existsSync(stopSignalPath)) {
    rmSync(stopSignalPath, { force: true });
  }

  const sessionStartMs = Date.now();
  const actualStartedAt = new Date(sessionStartMs).toISOString();
  const store = new NightShiftStateStore(config.storageDir);
  const initialState = store.loadOrCreateSession(config.sessionDurationMs);
  const logger = new RunLogger(config.runsDir, initialState.sessionId, config);
  const pollIntervalMs = options.pollIntervalMs ?? config.pollIntervalMs;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? config.shutdownTimeoutMs;

  let cyclesExecuted = 0;
  let failedCycles = 0;
  let recoveryEvents = initialState.pendingIssues.length > 0 ? 1 : 0;
  const totalOutcomes: IssueOutcomeRecord[] = [];
  let lastSummary: NightShiftRunSummary | undefined;
  let stoppedReason: NightShiftSessionSummary["stoppedReason"] = "session_expired";

  logger.info(
    "orchestrator",
    `Starting autonomous Night Shift session ${initialState.sessionId} (mode: ${config.competitionMode ? "competition/unlimited" : `testing/${config.runDurationMinutes} min`}, actual start: ${actualStartedAt})`,
    {
      agentName: "orchestrator",
      taskId: "session",
      stage: "startup",
      status: "started",
      data: {
        executionMode: config.competitionMode ? "competition" : "testing",
        runDurationMinutes: config.runDurationMinutes,
        sessionDurationMs: config.sessionDurationMs,
        shutdownTimeoutMs,
        startedAt: actualStartedAt,
        pollIntervalMs,
        maxConcurrency: config.maxConcurrency
      }
    }
  );

  while (true) {
    if (options.signal?.aborted || existsSync(stopSignalPath)) {
      stoppedReason = "graceful_stop";
      logger.info("orchestrator", "Graceful stop signal detected; ending Night Shift session.", {
        agentName: "orchestrator",
        taskId: "session",
        stage: "shutdown",
        status: "stopped"
      });
      break;
    }

    const currentState = store.loadState() ?? initialState;
    if (currentState.expiresAt && Date.now() >= new Date(currentState.expiresAt).getTime()) {
      stoppedReason = "session_expired";
      break;
    }

    if (options.maxCycles !== undefined && cyclesExecuted >= options.maxCycles) {
      stoppedReason = "max_cycles";
      break;
    }

    const cycleNumber = cyclesExecuted + failedCycles + 1;
    const shouldResume = cycleNumber === 1 && currentState.pendingIssues.length > 0;
    if (shouldResume) {
      recoveryEvents += 1;
    }

    const cyclePromise = runNightShift({
      ...options,
      resume: shouldResume,
      keepSessionOpen: true
    });

    let shutdownTimer: NodeJS.Timeout | undefined;

    try {
      if (currentState.expiresAt) {
        const remainingUntilExpiry = new Date(currentState.expiresAt).getTime() - Date.now();
        const graceMs = Math.max(0, remainingUntilExpiry) + shutdownTimeoutMs;
        lastSummary = await Promise.race([
          cyclePromise,
          new Promise<never>((_resolve, reject) => {
            shutdownTimer = setTimeout(() => {
              reject(new Error(`Graceful shutdown timeout (${shutdownTimeoutMs}ms) exceeded while finishing active task.`));
            }, graceMs);
          })
        ]);
      } else {
        lastSummary = await cyclePromise;
      }
      cyclesExecuted += 1;
      totalOutcomes.push(...lastSummary.outcomes);
      logger.info("orchestrator", `Cycle ${cycleNumber} succeeded (total successful cycles: ${cyclesExecuted})`, {
        agentName: "orchestrator",
        taskId: "session",
        stage: "executing",
        status: "succeeded"
      });
    } catch (error) {
      failedCycles += 1;
      const msg = error instanceof Error ? error.message : String(error);
      logger.error("orchestrator", `Cycle ${cycleNumber} failed (not counted as completed cycle; failedCycles=${failedCycles}): ${msg}`, {
        agentName: "orchestrator",
        taskId: "session",
        stage: "executing",
        status: "failed",
        error: msg
      });
      if (msg.includes("Graceful shutdown timeout")) {
        stoppedReason = "session_expired";
        break;
      }
    } finally {
      if (shutdownTimer) {
        clearTimeout(shutdownTimer);
      }
    }

    if (options.signal?.aborted || existsSync(stopSignalPath)) {
      stoppedReason = "graceful_stop";
      break;
    }
    if (options.maxCycles !== undefined && cyclesExecuted >= options.maxCycles) {
      stoppedReason = "max_cycles";
      break;
    }

    const refreshedState = store.loadState() ?? currentState;
    if (refreshedState.expiresAt) {
      const remainingMs = new Date(refreshedState.expiresAt).getTime() - Date.now();
      if (remainingMs <= 0) {
        stoppedReason = "session_expired";
        break;
      }
      await sleepWithAbort(Math.min(pollIntervalMs, remainingMs), options.signal);
    } else {
      await sleepWithAbort(pollIntervalMs, options.signal);
    }
  }

  if (existsSync(stopSignalPath)) {
    rmSync(stopSignalPath, { force: true });
  }

  const actualEndedAt = new Date().toISOString();
  const totalExecutionTimeMs = Date.now() - sessionStartMs;
  const reachedSixHours = totalExecutionTimeMs >= 6 * 60 * 60 * 1000;
  if (!options.keepSessionOpen) {
    store.setStage("completed");
  }
  const finalState = store.loadState() ?? initialState;
  const reportPath = generateMorningReport({
    state: finalState,
    reportsDir: config.reportsDir,
    logFilePath: logger.logFilePath,
    scoutSummary: `Completed ${cyclesExecuted} Night Shift monitoring cycle(s) (${stoppedReason}).`,
    processedThisRun: totalOutcomes,
    metrics: {
      recoveryEvents,
      totalExecutionTimeMs
    }
  });

  logger.info(
    "orchestrator",
    `Night Shift session ${finalState.sessionId} ended (${stoppedReason}). Mode: ${config.competitionMode ? "competition/unlimited" : `${config.runDurationMinutes} min`} | Elapsed: ${(totalExecutionTimeMs / 1000).toFixed(2)}s | 6h reached: ${reachedSixHours} | Start: ${actualStartedAt} | End: ${actualEndedAt}`,
    {
      agentName: "orchestrator",
      taskId: "session",
      stage: "completed",
      status: "stopped",
      data: {
        executionMode: config.competitionMode ? "competition" : "testing",
        runDurationMinutes: config.runDurationMinutes,
        startedAt: actualStartedAt,
        endedAt: actualEndedAt,
        totalExecutionTimeMs,
        reachedSixHours,
        stoppedReason
      }
    }
  );

  return {
    sessionId: finalState.sessionId,
    executionMode: config.competitionMode ? "competition" : "testing",
    configuredDurationMinutes: config.runDurationMinutes,
    startedAt: actualStartedAt,
    endedAt: actualEndedAt,
    elapsedMs: totalExecutionTimeMs,
    reachedSixHours,
    cyclesExecuted,
    totalOutcomes,
    recoveryEvents,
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
      store.setStage("planning");
      const plan = await runFixPlanner(issue, {
        model: config.model,
        targetRepo: config.targetRepo,
        runModel: params.runModel
      });
      store.saveAgentOutput(issue.key, { plan });
      store.recordCheckpoint({
        taskId,
        issueKey: issue.key,
        stage: "planning",
        savedAt: new Date().toISOString()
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
      store.setStage("executing");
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
        defaultTestCommand: config.testCommand,
        tirionBin: config.tirionBin,
        timeoutSeconds: config.tirionTimeoutSeconds,
        subagentSessionsFilePath: store.subagentSessionsFilePath,
        humanApproved,
        gitRunner: params.gitRunner,
        tirionExecutor: params.tirionExecutor,
        testRunner: params.testRunner
      });

      store.saveAgentOutput(issue.key, { workerResult });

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

  const existingThread = await workflowThreadState(checkpointer, taskId);
  if (existingThread) {
    logger.info("omega-workflow", `Found existing Omega checkpoint for ${taskId}; resuming thread.`);
  }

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
