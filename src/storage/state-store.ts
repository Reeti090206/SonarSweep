import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FileSubagentSessionStore, FileWorkflowRunStore } from "@future-agi/omega-core";
import type {
  CheckpointSummary,
  IssueOutcomeRecord,
  NightShiftState,
  PrioritizedIssue,
  SavedAgentOutputs,
  WorkflowStage
} from "../types.js";

/**
 * Manages crash-safe persistent state for SonarSweep:
 * - Atomic JSON state for task IDs, pending queue, agent outputs, stage, & timestamps
 * - Omega FileWorkflowRunStore for workflow superstep checkpoints
 * - Omega FileSubagentSessionStore for Tirion worker supervision records
 */
export class NightShiftStateStore {
  readonly stateFilePath: string;
  readonly workflowRunsFilePath: string;
  readonly subagentSessionsFilePath: string;
  readonly workflowRunStore: FileWorkflowRunStore;
  readonly subagentSessionStore: FileSubagentSessionStore;

  constructor(storageDir: string) {
    mkdirSync(storageDir, { recursive: true });
    this.stateFilePath = path.join(storageDir, "nightshift-state.json");
    this.workflowRunsFilePath = path.join(storageDir, "workflow-runs.json");
    this.subagentSessionsFilePath = path.join(storageDir, "subagent-sessions.json");
    this.workflowRunStore = new FileWorkflowRunStore(this.workflowRunsFilePath);
    this.subagentSessionStore = new FileSubagentSessionStore(this.subagentSessionsFilePath);
  }

  /**
   * Loads an existing session state from disk, or creates a fresh one.
   */
  loadOrCreateSession(sessionDurationMs: number | null, now: Date = new Date()): NightShiftState {
    const existing = this.loadState();
    if (
      existing &&
      existing.currentStage !== "completed" &&
      (existing.competitionMode ||
        (existing.expiresAt && new Date(existing.expiresAt).getTime() > now.getTime()))
    ) {
      return existing;
    }

    const fresh: NightShiftState = {
      sessionId: `nightshift-${now.toISOString().replace(/[:.]/g, "-")}`,
      startedAt: now.toISOString(),
      ...(sessionDurationMs !== null
        ? { expiresAt: new Date(now.getTime() + sessionDurationMs).toISOString() }
        : { competitionMode: true }),
      currentStage: "idle",
      completedTaskIds: existing?.completedTaskIds ?? [],
      pendingTaskIds: [],
      pendingIssues: [],
      agentOutputs: existing?.agentOutputs ?? {},
      processedIssues: existing?.processedIssues ?? {}
    };
    this.saveState(fresh);
    return fresh;
  }

  loadState(): NightShiftState | undefined {
    if (!existsSync(this.stateFilePath)) {
      return undefined;
    }
    const raw = readFileSync(this.stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<NightShiftState>;
    return {
      sessionId: parsed.sessionId ?? "unknown",
      startedAt: parsed.startedAt ?? new Date().toISOString(),
      expiresAt: parsed.expiresAt,
      competitionMode: parsed.competitionMode,
      currentStage: parsed.currentStage ?? "idle",
      lastCheckpointAt: parsed.lastCheckpointAt,
      lastCheckpoint: parsed.lastCheckpoint,
      activeWorkflowRunId: parsed.activeWorkflowRunId,
      completedTaskIds: parsed.completedTaskIds ?? [],
      pendingTaskIds: parsed.pendingTaskIds ?? [],
      pendingIssues: parsed.pendingIssues ?? [],
      agentOutputs: parsed.agentOutputs ?? {},
      processedIssues: parsed.processedIssues ?? {}
    };
  }

  /**
   * Writes state atomically using a temporary file + rename so crashes never corrupt JSON.
   */
  saveState(state: NightShiftState): void {
    const dir = path.dirname(this.stateFilePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmpPath, this.stateFilePath);
  }

  hasProcessedIssue(issueKey: string): boolean {
    const state = this.loadState();
    return Boolean(state?.processedIssues[issueKey]);
  }

  setStage(stage: WorkflowStage, now: Date = new Date()): NightShiftState {
    const current = this.requireState();
    const updated: NightShiftState = {
      ...current,
      currentStage: stage,
      lastCheckpointAt: now.toISOString()
    };
    this.saveState(updated);
    return updated;
  }

  setPendingQueue(issues: readonly PrioritizedIssue[], now: Date = new Date()): NightShiftState {
    const current = this.requireState();
    const pendingIssues = issues.filter((i) => !current.processedIssues[i.key]);
    const pendingTaskIds = pendingIssues.map((i) => `task-${current.sessionId}-${i.key}`);

    const updated: NightShiftState = {
      ...current,
      currentStage: pendingIssues.length > 0 ? "planning" : "completed",
      lastCheckpointAt: now.toISOString(),
      pendingIssues,
      pendingTaskIds
    };
    this.saveState(updated);
    return updated;
  }

  saveAgentOutput(
    issueKey: string,
    patch: Partial<SavedAgentOutputs>,
    now: Date = new Date()
  ): NightShiftState {
    const current = this.requireState();
    const existing = current.agentOutputs[issueKey] ?? {};
    const updated: NightShiftState = {
      ...current,
      lastCheckpointAt: now.toISOString(),
      agentOutputs: {
        ...current.agentOutputs,
        [issueKey]: { ...existing, ...patch }
      }
    };
    this.saveState(updated);
    return updated;
  }

  recordCheckpoint(checkpoint: CheckpointSummary): NightShiftState {
    const current = this.requireState();
    const updated: NightShiftState = {
      ...current,
      currentStage: checkpoint.stage,
      lastCheckpointAt: checkpoint.savedAt,
      lastCheckpoint: checkpoint
    };
    this.saveState(updated);
    return updated;
  }

  /**
   * Records a completed/rejected/failed issue outcome as a durable checkpoint
   * and moves its taskId from pendingTaskIds to completedTaskIds.
   */
  recordIssueOutcome(
    outcome: IssueOutcomeRecord,
    taskId?: string,
    now: Date = new Date()
  ): NightShiftState {
    const current = this.requireState();
    const resolvedTaskId = taskId ?? `task-${current.sessionId}-${outcome.issueKey}`;
    const completedTaskIds = current.completedTaskIds.includes(resolvedTaskId)
      ? current.completedTaskIds
      : [...current.completedTaskIds, resolvedTaskId];

    const pendingTaskIds = current.pendingTaskIds.filter((id) => id !== resolvedTaskId);
    const pendingIssues = current.pendingIssues.filter((i) => i.key !== outcome.issueKey);

    const updated: NightShiftState = {
      ...current,
      lastCheckpointAt: now.toISOString(),
      activeWorkflowRunId: undefined,
      completedTaskIds,
      pendingTaskIds,
      pendingIssues,
      lastCheckpoint: {
        taskId: resolvedTaskId,
        issueKey: outcome.issueKey,
        stage: "completed",
        savedAt: now.toISOString()
      },
      processedIssues: {
        ...current.processedIssues,
        [outcome.issueKey]: outcome
      }
    };
    this.saveState(updated);
    return updated;
  }

  setActiveWorkflowRunId(runId: string | undefined, now: Date = new Date()): NightShiftState {
    const current = this.requireState();
    const updated: NightShiftState = {
      ...current,
      lastCheckpointAt: now.toISOString(),
      activeWorkflowRunId: runId
    };
    this.saveState(updated);
    return updated;
  }

  private requireState(): NightShiftState {
    const current = this.loadState();
    if (!current) {
      throw new Error("NightShiftStateStore: session is not initialized.");
    }
    return current;
  }
}
