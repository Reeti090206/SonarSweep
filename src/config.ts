import dotenv from "dotenv";
import path from "node:path";
import { parseGitHubRepoUrl } from "./integrations/github.js";
import { trimTrailingSlashes } from "./utils/text.js";

export interface SonarSweepConfig {
  readonly model: string;
  readonly fallbackModel?: string;
  readonly firstByteTimeoutMs: number;
  readonly geminiApiKey?: string;
  readonly sonarQubeUrl: string;
  readonly sonarQubeToken?: string;
  readonly sonarQubeProjectKey?: string;
  readonly sonarQubeOrganization?: string;
  readonly githubRepoUrl?: string;
  readonly githubToken?: string;
  readonly githubOwner?: string;
  readonly githubRepo?: string;
  readonly targetRepo: string;
  readonly baseBranch: string;
  readonly testCommand: string;
  readonly workspaceSlug: string;
  readonly tirionBin: string;
  readonly tirionTimeoutSeconds: number;
  readonly competitionMode: boolean;
  readonly runDurationMinutes: number | null;
  readonly sessionDurationMs: number | null;
  readonly shutdownTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly maxRetries: number;
  readonly maxConcurrency: number;
  readonly maxIssuesPerCycle: number;
  readonly runsDir: string;
  readonly reportsDir: string;
  readonly storageDir: string;
  readonly workspacesDir: string;
}

const DEFAULT_RUN_DURATION_MINUTES = 360; // 6 hours
const DEFAULT_SESSION_MS = DEFAULT_RUN_DURATION_MINUTES * 60 * 1000;
const DEFAULT_MODEL = "google:gemini-3.5-flash-lite";
const DEFAULT_FALLBACK_MODEL = "google:gemini-3.5-flash-lite";
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 180_000;

/**
 * Loads key=value pairs from a local .env file into process.env using dotenv
 * without overwriting variables that are already set in the shell.
 */
export function loadDotEnv(envPath?: string): void {
  const resolved = envPath
    ? path.resolve(envPath)
    : process.env.SONARSWEEP_CONFIG_FILE?.trim()
      ? path.resolve(process.cwd(), process.env.SONARSWEEP_CONFIG_FILE.trim())
      : path.resolve(process.cwd(), ".env");
  dotenv.config({ path: resolved, quiet: true });
}

function sanitizeWorkspaceSlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  let start = 0;
  let end = cleaned.length;
  while (start < end && cleaned[start] === "-") start += 1;
  while (end > start && cleaned[end - 1] === "-") end -= 1;
  return cleaned.slice(start, end) || "default";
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
  const githubRepoUrl = env.GITHUB_REPO_URL?.trim() || undefined;
  const parsedFromUrl = githubRepoUrl ? parseGitHubRepoUrl(githubRepoUrl) : undefined;
  const githubOwner = env.GITHUB_OWNER?.trim() || parsedFromUrl?.owner || undefined;
  const githubRepo = env.GITHUB_REPO?.trim() || parsedFromUrl?.repo || undefined;
  const sonarQubeProjectKey = env.SONARQUBE_PROJECT_KEY?.trim() || undefined;

  const rawSlug =
    githubOwner && githubRepo
      ? `${githubOwner}-${githubRepo}`
      : sonarQubeProjectKey || path.basename(targetRepo) || "default";
  const workspaceSlug = sanitizeWorkspaceSlug(rawSlug);

  const rawDuration = env.RUN_DURATION_MINUTES?.trim();
  const isUnlimitedKeyword = rawDuration?.toLowerCase() === "unlimited";
  const competitionMode =
    env.COMPETITION_MODE?.trim().toLowerCase() === "true" || isUnlimitedKeyword;

  const hasRunDuration = rawDuration !== undefined && rawDuration !== "" && !isUnlimitedKeyword;
  const runDurationMinutes = competitionMode
    ? null
    : hasRunDuration
      ? parsePositiveInt(rawDuration, DEFAULT_RUN_DURATION_MINUTES, "RUN_DURATION_MINUTES")
      : env.SONARSWEEP_SESSION_MS?.trim()
        ? Math.max(1, Math.round(parsePositiveInt(env.SONARSWEEP_SESSION_MS, DEFAULT_SESSION_MS, "SONARSWEEP_SESSION_MS") / 60_000))
        : DEFAULT_RUN_DURATION_MINUTES;

  const sessionDurationMs = competitionMode
    ? null
    : hasRunDuration
      ? (runDurationMinutes as number) * 60_000
      : parsePositiveInt(env.SONARSWEEP_SESSION_MS, DEFAULT_SESSION_MS, "SONARSWEEP_SESSION_MS");

  const firstByteTimeoutMs = parsePositiveInt(
    env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS,
    DEFAULT_FIRST_BYTE_TIMEOUT_MS,
    "OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS"
  );
  if (process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS === undefined) {
    process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = String(firstByteTimeoutMs);
  }

  return {
    model: env.OMEGA_MODEL?.trim() || DEFAULT_MODEL,
    fallbackModel: env.OMEGA_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL,
    firstByteTimeoutMs,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || undefined,
    sonarQubeUrl: trimTrailingSlashes(env.SONARQUBE_URL?.trim() || "http://localhost:9000"),
    sonarQubeToken: env.SONARQUBE_TOKEN?.trim() || undefined,
    sonarQubeProjectKey,
    sonarQubeOrganization: env.SONARQUBE_ORGANIZATION?.trim() || undefined,
    githubRepoUrl,
    githubToken: env.GITHUB_TOKEN?.trim() || undefined,
    githubOwner,
    githubRepo,
    targetRepo,
    baseBranch: env.SONARSWEEP_BASE_BRANCH?.trim() || "main",
    testCommand: env.SONARSWEEP_TEST_COMMAND?.trim() || "npm test",
    workspaceSlug,
    tirionBin: env.TIRION_BIN?.trim() || "tirion",
    tirionTimeoutSeconds: parsePositiveInt(env.TIRION_TIMEOUT_SECONDS, 300, "TIRION_TIMEOUT_SECONDS"),
    competitionMode,
    runDurationMinutes,
    sessionDurationMs,
    shutdownTimeoutMs: parsePositiveInt(env.SHUTDOWN_TIMEOUT_MS, 60_000, "SHUTDOWN_TIMEOUT_MS"),
    pollIntervalMs: parsePositiveInt(env.SONARSWEEP_POLL_INTERVAL_MS, 5 * 60 * 1000, "SONARSWEEP_POLL_INTERVAL_MS"),
    maxRetries: parsePositiveInt(env.SONARSWEEP_MAX_RETRIES, 2, "SONARSWEEP_MAX_RETRIES"),
    maxConcurrency: parsePositiveInt(env.SONARSWEEP_MAX_CONCURRENCY, 1, "SONARSWEEP_MAX_CONCURRENCY"),
    maxIssuesPerCycle: parsePositiveInt(env.SONARSWEEP_MAX_ISSUES_PER_CYCLE, 5, "SONARSWEEP_MAX_ISSUES_PER_CYCLE"),
    runsDir: path.resolve(cwd, "runs", workspaceSlug),
    reportsDir: path.resolve(cwd, "reports", workspaceSlug),
    storageDir: path.resolve(cwd, "runs", workspaceSlug, "state"),
    workspacesDir: path.resolve(cwd, "data", "workspaces", workspaceSlug)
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
  const secrets = [
    config.geminiApiKey,
    config.sonarQubeToken,
    config.githubToken,
    config.githubToken ? Buffer.from(`x-access-token:${config.githubToken}`, "utf8").toString("base64") : undefined
  ].filter((s): s is string => typeof s === "string" && s.length >= 4);

  for (const secret of secrets) {
    output = output.split(secret).join("[REDACTED]");
  }
  output = output.replace(/(AUTHORIZATION:\s*basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]");
  return output;
}

function isMissingOrPlaceholder(value: string | undefined): boolean {
  if (!value || value.trim() === "") {
    return true;
  }
  const lower = value.trim().toLowerCase();
  return lower.startsWith("your_") && lower.endsWith("_here");
}

/**
 * Validates required API credentials at startup and throws a clear, secret-free error if missing.
 */
export function validateStartupCredentials(
  config: SonarSweepConfig,
  options: { readonly requireGitHub?: boolean } = {}
): void {
  const missing: string[] = [];

  if (isMissingOrPlaceholder(config.geminiApiKey)) {
    missing.push("GEMINI_API_KEY (create at https://aistudio.google.com/apikey)");
  }
  if (isMissingOrPlaceholder(config.sonarQubeToken)) {
    missing.push("SONARQUBE_TOKEN (create in SonarQube -> My Account -> Security)");
  }
  if (isMissingOrPlaceholder(config.sonarQubeProjectKey)) {
    missing.push("SONARQUBE_PROJECT_KEY (copy from SonarQube -> Project Information)");
  }
  if (options.requireGitHub && isMissingOrPlaceholder(config.githubToken)) {
    missing.push("GITHUB_TOKEN (create at https://github.com/settings/tokens)");
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required credentials in .env or environment variables:\n- ${missing.join("\n- ")}\nCopy .env.example to .env and fill in your own keys.`
    );
  }
}
