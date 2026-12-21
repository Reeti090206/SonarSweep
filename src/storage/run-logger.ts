import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactSecrets, type SonarSweepConfig } from "../config.js";

export type LogLevel = "info" | "warn" | "error";

export interface RunLogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly phase: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

/**
 * Writes timestamped JSONL execution logs to runs/ and prints human-friendly summaries.
 * Automatically redacts any configured secrets before writing.
 */
export class RunLogger {
  readonly logFilePath: string;
  private readonly secretConfig: Pick<SonarSweepConfig, "geminiApiKey" | "sonarQubeToken">;

  constructor(
    runsDir: string,
    sessionId: string,
    secretConfig: Pick<SonarSweepConfig, "geminiApiKey" | "sonarQubeToken">
  ) {
    mkdirSync(runsDir, { recursive: true });
    const safeSession = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    this.logFilePath = path.join(runsDir, `${safeSession}.jsonl`);
    this.secretConfig = secretConfig;
  }

  log(level: LogLevel, phase: string, message: string, data?: Record<string, unknown>): void {
    const entry: RunLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      phase,
      message: redactSecrets(message, this.secretConfig),
      ...(data ? { data: this.sanitizeData(data) } : {})
    };

    appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, "utf8");
    const prefix = `[${entry.timestamp}] [${level.toUpperCase()}] [${phase}]`;
    if (level === "error") {
      console.error(`${prefix} ${entry.message}`);
    } else if (level === "warn") {
      console.warn(`${prefix} ${entry.message}`);
    } else {
      console.log(`${prefix} ${entry.message}`);
    }
  }

  info(phase: string, message: string, data?: Record<string, unknown>): void {
    this.log("info", phase, message, data);
  }

  warn(phase: string, message: string, data?: Record<string, unknown>): void {
    this.log("warn", phase, message, data);
  }

  error(phase: string, message: string, data?: Record<string, unknown>): void {
    this.log("error", phase, message, data);
  }

  private sanitizeData(data: Record<string, unknown>): Record<string, unknown> {
    const serialized = JSON.stringify(data);
    const redacted = redactSecrets(serialized, this.secretConfig);
    return JSON.parse(redacted) as Record<string, unknown>;
  }
}
