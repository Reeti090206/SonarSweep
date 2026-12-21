import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactSecrets, type SonarSweepConfig } from "../config.js";
import type { WorkflowStage } from "../types.js";

export type LogLevel = "info" | "warn" | "error";

export type ExecutionLogStatus =
  | "started"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "recovered"
  | "stopped";

export interface RunLogEntry {
  readonly sessionId: string;
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly agentName: string;
  readonly taskId: string;
  readonly stage: WorkflowStage | "startup" | "shutdown";
  readonly status: ExecutionLogStatus;
  readonly message: string;
  readonly error?: string;
  readonly data?: Record<string, unknown>;
}

export interface LogEventInput {
  readonly agentName?: string;
  readonly taskId?: string;
  readonly stage?: WorkflowStage | "startup" | "shutdown";
  readonly status?: ExecutionLogStatus;
  readonly error?: string;
  readonly data?: Record<string, unknown>;
}

/**
 * Writes structured timestamped JSONL logs inside runs/ with automatic secret redaction.
 */
export class RunLogger {
  readonly logFilePath: string;
  readonly sessionId: string;
  private readonly secretConfig: Pick<SonarSweepConfig, "geminiApiKey" | "sonarQubeToken" | "githubToken">;

  constructor(
    runsDir: string,
    sessionId: string,
    secretConfig: Pick<SonarSweepConfig, "geminiApiKey" | "sonarQubeToken" | "githubToken">
  ) {
    mkdirSync(runsDir, { recursive: true });
    this.sessionId = sessionId;
    const safeSession = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    this.logFilePath = path.join(runsDir, `${safeSession}.jsonl`);
    this.secretConfig = secretConfig;
  }

  log(
    level: LogLevel,
    phase: string,
    message: string,
    metaOrData?: LogEventInput | Record<string, unknown>
  ): void {
    const meta = (metaOrData ?? {}) as LogEventInput;
    const entry: RunLogEntry = {
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      level,
      agentName: meta.agentName ?? phase,
      taskId: meta.taskId ?? "session",
      stage: meta.stage ?? "idle",
      status: meta.status ?? (level === "error" ? "failed" : "running"),
      message: redactSecrets(message, this.secretConfig),
      ...(meta.error ? { error: redactSecrets(meta.error, this.secretConfig) } : {}),
      ...(meta.data
        ? { data: this.sanitizeData(meta.data) }
        : !("agentName" in meta || "taskId" in meta || "stage" in meta || "status" in meta || "error" in meta) &&
            metaOrData &&
            Object.keys(metaOrData).length > 0
          ? { data: this.sanitizeData(metaOrData as Record<string, unknown>) }
          : {})
    };

    appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, "utf8");
    const prefix = `[${entry.timestamp}] [${level.toUpperCase()}] [${entry.agentName}] [${entry.taskId}] [${entry.stage}:${entry.status}]`;
    if (level === "error") {
      console.error(`${prefix} ${entry.message}`);
    } else if (level === "warn") {
      console.warn(`${prefix} ${entry.message}`);
    } else {
      console.log(`${prefix} ${entry.message}`);
    }
  }

  info(phase: string, message: string, meta?: LogEventInput | Record<string, unknown>): void {
    this.log("info", phase, message, meta);
  }

  warn(phase: string, message: string, meta?: LogEventInput | Record<string, unknown>): void {
    this.log("warn", phase, message, meta);
  }

  error(phase: string, message: string, meta?: LogEventInput | Record<string, unknown>): void {
    this.log("error", phase, message, meta);
  }

  private sanitizeData(data: Record<string, unknown>): Record<string, unknown> {
    const serialized = JSON.stringify(data);
    const redacted = redactSecrets(serialized, this.secretConfig);
    return JSON.parse(redacted) as Record<string, unknown>;
  }
}
