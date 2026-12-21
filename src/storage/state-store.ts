import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FileSubagentSessionStore, FileWorkflowRunStore } from "@future-agi/omega-core";
import type { IssueOutcomeRecord, NightShiftState } from "../types.js";

/**
 * Manages crash-safe persistent state for SonarSweep:
 * - Atomic JSON state for deduplication & 6-hour session tracking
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
  loadOrCreateSession(sessionDurationMs: number, now: Date = new Date()): NightShiftState {
    const existing = this.loadState();
    if (existing && new Date(existing.expiresAt).getTime() > now.getTime()) {
      return existing;
    }

    const fresh: NightShiftState = {
      sessionId: `nightshift-${now.toISOString().replace(/[:.]/g, "-")}`,
      startedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + sessionDurationMs).toISOString(),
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
    return JSON.parse(raw) as NightShiftState;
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

  /**
   * Checks whether an issue has already been processed in this or a prior session.
   */
  hasProcessedIssue(issueKey: string): boolean {
    const state = this.loadState();
    return Boolean(state?.processedIssues[issueKey]);
  }

  /**
   * Records a completed/rejected/failed issue outcome as a durable checkpoint.
   */
  recordIssueOutcome(outcome: IssueOutcomeRecord, now: Date = new Date()): NightShiftState {
    const current = this.loadState();
    if (!current) {
      throw new Error("Cannot record issue outcome before a NightShift session is initialized.");
    }

    const updated: NightShiftState = {
      ...current,
      lastCheckpointAt: now.toISOString(),
      activeWorkflowRunId: undefined,
      processedIssues: {
        ...current.processedIssues,
        [outcome.issueKey]: outcome
      }
    };
    this.saveState(updated);
    return updated;
  }

  setActiveWorkflowRunId(runId: string | undefined, now: Date = new Date()): NightShiftState {
    const current = this.loadState();
    if (!current) {
      throw new Error("Cannot set active workflow run before a NightShift session is initialized.");
    }

    const updated: NightShiftState = {
      ...current,
      lastCheckpointAt: now.toISOString(),
      activeWorkflowRunId: runId
    };
    this.saveState(updated);
    return updated;
  }
}
