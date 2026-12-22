import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OmegaRunFn } from "../agents/sonar-scout.js";
import type { TestCommandRunner, TirionExecutor } from "../agents/tirion-worker.js";
import type { SonarSweepConfig } from "../config.js";
import type { GitRunner } from "../integrations/git.js";
import { ensureLocalRepoCheckout } from "../integrations/github.js";
import {
  fetchSonarQubeIssues,
  fetchSonarQubeQualityGate,
  type SonarQubeQualityGateResult
} from "../integrations/sonarqube.js";
import {
  toRepoReportSlug,
  writeAggregateSummaryReport,
  writeRepoJsonReport
} from "../reports/json-reports.js";
import { RunLogger } from "../storage/run-logger.js";
import { NightShiftStateStore } from "../storage/state-store.js";
import type {
  AggregateSummaryReport,
  MultiRepoRunState,
  RepoIssueReportItem,
  RepoJsonReport,
  RepoScanTarget,
  SonarIssue
} from "../types.js";
import { getStopSignalPath, runNightShift } from "./night-shift.js";

export interface MultiRepoRunOptions {
  readonly config: SonarSweepConfig;
  readonly repos: readonly RepoScanTarget[];
  readonly runId?: string;
  readonly resume?: boolean;
  readonly retryFailedOnly?: boolean;
  readonly maxConcurrency?: number;
  readonly maxCycles?: number;
  readonly continuous?: boolean;
  readonly pollIntervalMs?: number;
  readonly multiRepoBaseDir?: string;
  readonly signal?: AbortSignal;
  readonly fetchIssuesForRepo?: (repo: RepoScanTarget) => Promise<SonarIssue[]>;
  readonly fetchQualityGateForRepo?: (repo: RepoScanTarget) => Promise<SonarQubeQualityGateResult>;
  readonly prepareRepoCheckout?: (repo: RepoScanTarget, workspaceDir: string) => Promise<string>;
  readonly runModel?: OmegaRunFn;
  readonly gitRunner?: GitRunner;
  readonly tirionExecutor?: TirionExecutor;
  readonly testRunner?: TestCommandRunner;
}

export interface MultiRepoRunResult {
  readonly runId: string;
  readonly runDir: string;
  readonly stateFilePath: string;
  readonly summaryFilePath: string;
  readonly summary: AggregateSummaryReport;
  readonly repoReports: readonly RepoJsonReport[];
  readonly state: MultiRepoRunState;
}

function saveRunStateAtomic(stateFilePath: string, state: MultiRepoRunState): void {
  mkdirSync(path.dirname(stateFilePath), { recursive: true });
  const tmpPath = `${stateFilePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmpPath, stateFilePath);
}

export function loadMultiRepoRunState(runDir: string): MultiRepoRunState | undefined {
  const filePath = path.join(runDir, "run-state.json");
  if (!existsSync(filePath)) return undefined;
  return JSON.parse(readFileSync(filePath, "utf8")) as MultiRepoRunState;
}

export function loadExistingRepoReports(runDir: string): RepoJsonReport[] {
  const reposDir = path.join(runDir, "repos");
  if (!existsSync(reposDir)) return [];
  const files = readdirSync(reposDir).filter((f) => f.endsWith(".json"));
  return files.map((f) => JSON.parse(readFileSync(path.join(reposDir, f), "utf8")) as RepoJsonReport);
}

export function listMultiRepoRuns(baseDir: string): MultiRepoRunState[] {
  if (!existsSync(baseDir)) return [];
  const dirs = readdirSync(baseDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const states: MultiRepoRunState[] = [];
  for (const dir of dirs) {
    const loaded = loadMultiRepoRunState(path.join(baseDir, dir.name));
    if (loaded) states.push(loaded);
  }
  return states.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * Executes an isolated multi-repository autonomous scan & fix run.
 * Supports bounded concurrency, fault isolation, duration deadlines,
 * crash recovery, duplicate prevention, and per-repo + aggregate JSON reports.
 */
export async function runMultiRepoNightShift(
  options: MultiRepoRunOptions
): Promise<MultiRepoRunResult> {
  const { config } = options;
  const baseDir = options.multiRepoBaseDir ?? path.resolve(process.cwd(), "runs", "multi-repo");
  const now = new Date();
  const runId = options.runId ?? `multi-${now.toISOString().replace(/[:.]/g, "-")}`;
  const runDir = path.join(baseDir, runId);
  const stateFilePath = path.join(runDir, "run-state.json");
  mkdirSync(runDir, { recursive: true });

  const stopSignalPath = getStopSignalPath(baseDir);
  if (!options.resume && existsSync(stopSignalPath)) {
    rmSync(stopSignalPath, { force: true });
  }

  let state = loadMultiRepoRunState(runDir);
  const isResuming = Boolean(options.resume && state);
  let recoveryEvents = state?.recoveryEvents ?? 0;

  if (!state) {
    const expiresAt =
      !config.competitionMode && config.sessionDurationMs !== null
        ? new Date(now.getTime() + config.sessionDurationMs).toISOString()
        : undefined;
    const repoStatuses: Record<string, MultiRepoRunState["repoStatuses"][string]> = {};
    for (const r of options.repos) {
      repoStatuses[r.fullName] = "pending";
    }
    state = {
      runId,
      startedAt: now.toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
      ...(config.competitionMode ? { competitionMode: true } : {}),
      configuredDurationMinutes: config.runDurationMinutes,
      cyclesExecuted: 0,
      status: "running",
      selectedRepos: options.repos,
      completedRepos: [],
      failedRepos: [],
      pendingRepos: options.repos.map((r) => r.fullName),
      repoStatuses,
      recoveryEvents: 0,
      lastCheckpointAt: now.toISOString()
    };
    saveRunStateAtomic(stateFilePath, state);
  } else if (options.retryFailedOnly) {
    recoveryEvents += 1;
    const toRetry = [...state.failedRepos];
    const repoStatuses = { ...state.repoStatuses };
    for (const name of toRetry) {
      repoStatuses[name] = "pending";
    }
    state = {
      ...state,
      status: "running",
      failedRepos: [],
      pendingRepos: Array.from(new Set([...state.pendingRepos, ...toRetry])),
      repoStatuses,
      recoveryEvents,
      lastCheckpointAt: now.toISOString()
    };
    saveRunStateAtomic(stateFilePath, state);
  } else if (isResuming) {
    recoveryEvents += 1;
    state = {
      ...state,
      status: "running",
      recoveryEvents,
      lastCheckpointAt: now.toISOString()
    };
    saveRunStateAtomic(stateFilePath, state);
  }

  const logger = new RunLogger(runDir, runId, config);
  logger.info(
    "multi-repo",
    `${isResuming ? "Resuming" : "Starting"} multi-repo run ${runId} (${state.pendingRepos.length} pending, ${state.completedRepos.length} completed, duration: ${config.runDurationMinutes} min)`,
    {
      agentName: "multi-repo-orchestrator",
      taskId: runId,
      stage: isResuming ? "executing" : "startup",
      status: isResuming ? "recovered" : "started"
    }
  );

  const existingReports = new Map<string, RepoJsonReport>();
  for (const rep of loadExistingRepoReports(runDir)) {
    existingReports.set(rep.repoName, rep);
  }

  // Filter out already completed repositories to prevent duplicate fixes & reports
  const completedSet = new Set(state.completedRepos);
  const queue = state.selectedRepos.filter(
    (r) => state!.pendingRepos.includes(r.fullName) && !completedSet.has(r.fullName)
  );

  const concurrency = Math.max(1, options.maxConcurrency ?? config.maxConcurrency);

  const processSingleRepo = async (target: RepoScanTarget): Promise<void> => {
    const repoSlug = toRepoReportSlug(target.fullName);
    const repoStartedAt = new Date().toISOString();

    state = {
      ...state!,
      repoStatuses: { ...state!.repoStatuses, [target.fullName]: "running" },
      lastCheckpointAt: repoStartedAt
    };
    saveRunStateAtomic(stateFilePath, state);

    logger.info("multi-repo", `Scanning repository ${target.fullName}`, {
      agentName: "multi-repo-orchestrator",
      taskId: `${runId}:${target.fullName}`,
      stage: "executing",
      status: "running"
    });

    const repoRunsDir = path.join(runDir, "workspaces", repoSlug, "runs");
    const repoReportsDir = path.join(runDir, "workspaces", repoSlug, "reports");
    const repoStorageDir = path.join(repoRunsDir, "state");
    const repoWorkspaceDir = path.join(runDir, "workspaces", repoSlug, "repo");

    try {
      const repoGitHubToken =
        (target.githubTokenEnv ? process.env[target.githubTokenEnv]?.trim() : undefined) ||
        config.githubToken;
      const repoSonarToken =
        (target.sonarQubeTokenEnv ? process.env[target.sonarQubeTokenEnv]?.trim() : undefined) ||
        config.sonarQubeToken;
      const repoSonarUrl = target.sonarQubeUrl ?? config.sonarQubeUrl;
      const repoSonarOrg = target.sonarQubeOrganization ?? config.sonarQubeOrganization;

      const localRepoPath = target.localPath
        ? target.localPath
        : options.prepareRepoCheckout
          ? await options.prepareRepoCheckout(target, repoWorkspaceDir)
          : await ensureLocalRepoCheckout(
              {
                repoUrl: target.htmlUrl,
                workspaceDir: repoWorkspaceDir,
                baseBranch: target.defaultBranch,
                token: repoGitHubToken
              },
              options.gitRunner
            );

      const repoConfig: SonarSweepConfig = {
        ...config,
        githubToken: repoGitHubToken,
        githubRepoUrl: target.htmlUrl,
        githubOwner: target.owner,
        githubRepo: target.repo,
        sonarQubeUrl: repoSonarUrl,
        sonarQubeToken: repoSonarToken,
        sonarQubeOrganization: repoSonarOrg,
        sonarQubeProjectKey: target.sonarQubeProjectKey ?? `${target.owner}_${target.repo}`,
        targetRepo: localRepoPath,
        baseBranch: target.defaultBranch,
        workspaceSlug: repoSlug,
        runsDir: repoRunsDir,
        reportsDir: repoReportsDir,
        storageDir: repoStorageDir,
        workspacesDir: repoWorkspaceDir
      };

      const qualityGate = options.fetchQualityGateForRepo
        ? await options.fetchQualityGateForRepo(target)
        : await fetchSonarQubeQualityGate({
            baseUrl: repoConfig.sonarQubeUrl,
            token: repoConfig.sonarQubeToken,
            projectKey: repoConfig.sonarQubeProjectKey
          });

      if (qualityGate.status === "UNAVAILABLE") {
        throw new Error(
          qualityGate.error
            ? `SonarQube verification unavailable for ${repoConfig.sonarQubeProjectKey}: ${qualityGate.error}`
            : `SonarQube verification unavailable for ${repoConfig.sonarQubeProjectKey}.`
        );
      }

      let fetchedIssues: SonarIssue[] = [];
      const nightShiftSummary = await runNightShift({
        config: repoConfig,
        fetchIssues: async () => {
          fetchedIssues = options.fetchIssuesForRepo
            ? await options.fetchIssuesForRepo(target)
            : await fetchSonarQubeIssues({
                baseUrl: repoConfig.sonarQubeUrl,
                token: repoConfig.sonarQubeToken,
                projectKey: repoConfig.sonarQubeProjectKey,
                organization: repoConfig.sonarQubeOrganization
              });
          return fetchedIssues;
        },
        runModel: options.runModel,
        gitRunner: options.gitRunner,
        tirionExecutor: options.tirionExecutor,
        testRunner: options.testRunner
      });

      const repoStore = new NightShiftStateStore(repoStorageDir);
      const repoState = repoStore.loadState();

      const outcomeByKey = new Map(nightShiftSummary.outcomes.map((o) => [o.issueKey, o]));
      const issueItems: RepoIssueReportItem[] = fetchedIssues.map((issue) => {
        const outcome = outcomeByKey.get(issue.key);
        const savedPlan = repoState?.agentOutputs[issue.key]?.plan;
        return {
          issueKey: issue.key,
          category: issue.category,
          severity: issue.severity,
          filePath: issue.filePath,
          ...(issue.line !== undefined ? { line: issue.line } : {}),
          description: issue.message,
          ...(savedPlan?.summary ? { suggestedFix: savedPlan.summary } : {}),
          fixStatus: outcome?.status ?? "not_attempted",
          testResult:
            outcome?.testsPassed === true
              ? "passed"
              : outcome?.testsPassed === false
                ? "failed"
                : "not_run",
          ...(outcome?.branchName ? { branchName: outcome.branchName } : {})
        };
      });

      const repoReport: RepoJsonReport = {
        runId,
        repoUrl: target.htmlUrl,
        repoName: target.fullName,
        scanStatus: "completed",
        startedAt: repoStartedAt,
        endedAt: new Date().toISOString(),
        sonarQubeVerificationStatus: qualityGate.status,
        issues: issueItems
      };

      writeRepoJsonReport(runDir, repoReport);
      existingReports.set(target.fullName, repoReport);

      state = {
        ...state!,
        completedRepos: Array.from(new Set([...state!.completedRepos, target.fullName])),
        pendingRepos: state!.pendingRepos.filter((name) => name !== target.fullName),
        repoStatuses: { ...state!.repoStatuses, [target.fullName]: "completed" },
        lastCheckpointAt: new Date().toISOString()
      };
      saveRunStateAtomic(stateFilePath, state);

      logger.info("multi-repo", `Completed repository ${target.fullName}`, {
        agentName: "multi-repo-orchestrator",
        taskId: `${runId}:${target.fullName}`,
        stage: "completed",
        status: "succeeded"
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const failedReport: RepoJsonReport = {
        runId,
        repoUrl: target.htmlUrl,
        repoName: target.fullName,
        scanStatus: "failed",
        startedAt: repoStartedAt,
        endedAt: new Date().toISOString(),
        sonarQubeVerificationStatus: "UNAVAILABLE",
        issues: [],
        error: errorMsg
      };
      writeRepoJsonReport(runDir, failedReport);
      existingReports.set(target.fullName, failedReport);

      state = {
        ...state!,
        failedRepos: Array.from(new Set([...state!.failedRepos, target.fullName])),
        pendingRepos: state!.pendingRepos.filter((name) => name !== target.fullName),
        repoStatuses: { ...state!.repoStatuses, [target.fullName]: "failed" },
        lastCheckpointAt: new Date().toISOString()
      };
      saveRunStateAtomic(stateFilePath, state);

      logger.error("multi-repo", `Repository ${target.fullName} failed without stopping run: ${errorMsg}`, {
        agentName: "multi-repo-orchestrator",
        taskId: `${runId}:${target.fullName}`,
        stage: "executing",
        status: "failed",
        error: errorMsg
      });
    }
  };

  const workerLoop = async (
    activeQueue: readonly RepoScanTarget[],
    cursorRef: { value: number }
  ): Promise<void> => {
    while (true) {
      if (options.signal?.aborted || existsSync(stopSignalPath)) {
        break;
      }
      if (state!.expiresAt && Date.now() >= new Date(state!.expiresAt).getTime()) {
        break;
      }
      const idx = cursorRef.value;
      cursorRef.value += 1;
      if (idx >= activeQueue.length) {
        break;
      }
      await processSingleRepo(activeQueue[idx]);
    }
  };

  const pollIntervalMs = options.pollIntervalMs ?? config.pollIntervalMs;
  let cyclesExecuted = state.cyclesExecuted ?? 0;
  let currentQueue: readonly RepoScanTarget[] = queue;

  while (true) {
    if (options.signal?.aborted || existsSync(stopSignalPath)) {
      break;
    }
    if (state.expiresAt && Date.now() >= new Date(state.expiresAt).getTime()) {
      break;
    }
    if (options.maxCycles !== undefined && cyclesExecuted >= options.maxCycles) {
      break;
    }

    cyclesExecuted += 1;
    state = { ...state, cyclesExecuted, lastCheckpointAt: new Date().toISOString() };
    saveRunStateAtomic(stateFilePath, state);

    const cursorRef = { value: 0 };
    const workers = Array.from(
      { length: Math.min(concurrency, Math.max(1, currentQueue.length)) },
      () => workerLoop(currentQueue, cursorRef)
    );
    await Promise.all(workers);

    if (!config.competitionMode && !options.continuous) {
      break;
    }
    if (options.signal?.aborted || existsSync(stopSignalPath)) {
      break;
    }
    if (options.maxCycles !== undefined && cyclesExecuted >= options.maxCycles) {
      break;
    }

    // In competition mode, wait pollIntervalMs and prepare the next autonomous monitoring cycle
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        options.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, pollIntervalMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });

    if (options.signal?.aborted || existsSync(stopSignalPath)) {
      break;
    }

    // Re-queue all selected repos for the next monitoring cycle (NightShiftStateStore still prevents duplicate issue fixes)
    currentQueue = state.selectedRepos;
    const resetStatuses: Record<string, MultiRepoRunState["repoStatuses"][string]> = {};
    for (const r of state.selectedRepos) {
      resetStatuses[r.fullName] = "pending";
    }
    state = {
      ...state,
      completedRepos: [],
      pendingRepos: state.selectedRepos.map((r) => r.fullName),
      repoStatuses: resetStatuses,
      lastCheckpointAt: new Date().toISOString()
    };
    saveRunStateAtomic(stateFilePath, state);
  }

  const endedAt = new Date().toISOString();
  const finalStatus: MultiRepoRunState["status"] =
    options.signal?.aborted || existsSync(stopSignalPath)
      ? "stopped"
      : state.pendingRepos.length > 0
        ? "stopped"
        : "completed";

  state = {
    ...state,
    endedAt,
    status: finalStatus,
    lastCheckpointAt: endedAt
  };
  saveRunStateAtomic(stateFilePath, state);

  const repoReports = Array.from(existingReports.values());
  const { summary, filePath: summaryFilePath } = writeAggregateSummaryReport(
    runDir,
    state,
    repoReports,
    endedAt
  );

  logger.info("multi-repo", `Multi-repo run ${runId} finished with status=${finalStatus}`, {
    agentName: "multi-repo-orchestrator",
    taskId: runId,
    stage: "completed",
    status: finalStatus === "completed" ? "succeeded" : "stopped",
    data: {
      completed: summary.repositoriesCompleted,
      failed: summary.repositoriesFailed,
      pending: summary.repositoriesPending,
      summaryFilePath
    }
  });

  return {
    runId,
    runDir,
    stateFilePath,
    summaryFilePath,
    summary,
    repoReports,
    state
  };
}
