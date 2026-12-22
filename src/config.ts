import dotenv from "dotenv";
import path from "node:path";
import { trimTrailingSlashes } from "./utils/text.js";

export interface SonarSweepConfig {
  readonly model: string;
  readonly geminiApiKey?: string;
  readonly sonarQubeUrl: string;
  readonly sonarQubeToken?: string;
  readonly sonarQubeProjectKey?: string;
  readonly sonarQubeOrganization?: string;
  readonly githubToken?: string;
  readonly githubOwner?: string;
  readonly githubRepo?: string;
  readonly targetRepo: string;
  readonly baseBranch: string;
  readonly tirionBin: string;
  readonly tirionTimeoutSeconds: number;
  readonly runDurationMinutes: number;
  readonly sessionDurationMs: number;
  readonly shutdownTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly maxRetries: number;
  readonly maxConcurrency: number;
  readonly maxIssuesPerCycle: number;
  readonly runsDir: string;
  readonly reportsDir: string;
  readonly storageDir: string;
}

const DEFAULT_RUN_DURATION_MINUTES = 360; // 6 hours
const DEFAULT_SESSION_MS = DEFAULT_RUN_DURATION_MINUTES * 60 * 1000;
const DEFAULT_MODEL = "google:gemini-2.5-flash";

/**
 * Loads key=value pairs from a local .env file into process.env using dotenv
 * without overwriting variables that are already set in the shell.
 */
export function loadDotEnv(envPath: string = path.resolve(process.cwd(), ".env")): void {
  dotenv.config({ path: envPath, quiet: true });
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer.`);
  }
  return parsed;
}

/**
 * Builds and validates the runtime configuration from environment variables.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): SonarSweepConfig {
  const cwd = process.cwd();
  const targetRepo = path.resolve(cwd, env.SONARSWEEP_TARGET_REPO?.trim() || ".");

  const hasRunDuration = env.RUN_DURATION_MINUTES !== undefined && env.RUN_DURATION_MINUTES.trim() !== "";
  const runDurationMinutes = hasRunDuration
    ? parsePositiveInt(env.RUN_DURATION_MINUTES, DEFAULT_RUN_DURATION_MINUTES, "RUN_DURATION_MINUTES")
    : env.SONARSWEEP_SESSION_MS?.trim()
      ? Math.max(1, Math.round(parsePositiveInt(env.SONARSWEEP_SESSION_MS, DEFAULT_SESSION_MS, "SONARSWEEP_SESSION_MS") / 60_000))
      : DEFAULT_RUN_DURATION_MINUTES;

  const sessionDurationMs = hasRunDuration
    ? runDurationMinutes * 60_000
    : parsePositiveInt(env.SONARSWEEP_SESSION_MS, DEFAULT_SESSION_MS, "SONARSWEEP_SESSION_MS");

  return {
    model: env.OMEGA_MODEL?.trim() || DEFAULT_MODEL,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || undefined,
    sonarQubeUrl: trimTrailingSlashes(env.SONARQUBE_URL?.trim() || "http://localhost:9000"),
    sonarQubeToken: env.SONARQUBE_TOKEN?.trim() || undefined,
    sonarQubeProjectKey: env.SONARQUBE_PROJECT_KEY?.trim() || undefined,
    sonarQubeOrganization: env.SONARQUBE_ORGANIZATION?.trim() || undefined,
    githubToken: env.GITHUB_TOKEN?.trim() || undefined,
    githubOwner: env.GITHUB_OWNER?.trim() || undefined,
    githubRepo: env.GITHUB_REPO?.trim() || undefined,
    targetRepo,
    baseBranch: env.SONARSWEEP_BASE_BRANCH?.trim() || "main",
    tirionBin: env.TIRION_BIN?.trim() || "tirion",
    tirionTimeoutSeconds: parsePositiveInt(env.TIRION_TIMEOUT_SECONDS, 300, "TIRION_TIMEOUT_SECONDS"),
    runDurationMinutes,
    sessionDurationMs,
    shutdownTimeoutMs: parsePositiveInt(env.SHUTDOWN_TIMEOUT_MS, 60_000, "SHUTDOWN_TIMEOUT_MS"),
    pollIntervalMs: parsePositiveInt(env.SONARSWEEP_POLL_INTERVAL_MS, 5 * 60 * 1000, "SONARSWEEP_POLL_INTERVAL_MS"),
    maxRetries: parsePositiveInt(env.SONARSWEEP_MAX_RETRIES, 2, "SONARSWEEP_MAX_RETRIES"),
    maxConcurrency: parsePositiveInt(env.SONARSWEEP_MAX_CONCURRENCY, 1, "SONARSWEEP_MAX_CONCURRENCY"),
    maxIssuesPerCycle: parsePositiveInt(env.SONARSWEEP_MAX_ISSUES_PER_CYCLE, 5, "SONARSWEEP_MAX_ISSUES_PER_CYCLE"),
    runsDir: path.resolve(cwd, "runs"),
    reportsDir: path.resolve(cwd, "reports"),
    storageDir: path.resolve(cwd, "runs", "state")
  };
}

/**
 * Replaces any known secret values in a string before logging or saving reports.
 */
export function redactSecrets(
  text: string,
  config: Pick<SonarSweepConfig, "geminiApiKey" | "sonarQubeToken" | "githubToken">
): string {
  let output = text;
  const secrets = [config.geminiApiKey, config.sonarQubeToken, config.githubToken].filter(
    (s): s is string => typeof s === "string" && s.length >= 4
  );

  for (const secret of secrets) {
    output = output.split(secret).join("[REDACTED]");
  }
  return output;
}
