import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface SonarSweepConfig {
  readonly model: string;
  readonly geminiApiKey?: string;
  readonly sonarQubeUrl: string;
  readonly sonarQubeToken?: string;
  readonly sonarQubeProjectKey?: string;
  readonly sonarQubeOrganization?: string;
  readonly targetRepo: string;
  readonly baseBranch: string;
  readonly tirionBin: string;
  readonly tirionTimeoutSeconds: number;
  readonly sessionDurationMs: number;
  readonly maxIssuesPerCycle: number;
  readonly runsDir: string;
  readonly reportsDir: string;
  readonly storageDir: string;
}

const DEFAULT_SESSION_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_MODEL = "google:gemini-3.5-flash-lite";

/**
 * Loads key=value pairs from a local .env file into process.env
 * without overwriting variables that are already set in the shell.
 */
export function loadDotEnv(envPath: string = path.resolve(process.cwd(), ".env")): void {
  if (!existsSync(envPath)) {
    return;
  }

  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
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

  return {
    model: env.OMEGA_MODEL?.trim() || DEFAULT_MODEL,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || undefined,
    sonarQubeUrl: (env.SONARQUBE_URL?.trim() || "http://localhost:9000").replace(/\/+$/, ""),
    sonarQubeToken: env.SONARQUBE_TOKEN?.trim() || undefined,
    sonarQubeProjectKey: env.SONARQUBE_PROJECT_KEY?.trim() || undefined,
    sonarQubeOrganization: env.SONARQUBE_ORGANIZATION?.trim() || undefined,
    targetRepo,
    baseBranch: env.SONARSWEEP_BASE_BRANCH?.trim() || "main",
    tirionBin: env.TIRION_BIN?.trim() || "tirion",
    tirionTimeoutSeconds: parsePositiveInt(env.TIRION_TIMEOUT_SECONDS, 300, "TIRION_TIMEOUT_SECONDS"),
    sessionDurationMs: parsePositiveInt(env.SONARSWEEP_SESSION_MS, DEFAULT_SESSION_MS, "SONARSWEEP_SESSION_MS"),
    maxIssuesPerCycle: parsePositiveInt(env.SONARSWEEP_MAX_ISSUES_PER_CYCLE, 5, "SONARSWEEP_MAX_ISSUES_PER_CYCLE"),
    runsDir: path.resolve(cwd, "runs"),
    reportsDir: path.resolve(cwd, "reports"),
    storageDir: path.resolve(cwd, "runs", "state")
  };
}

/**
 * Replaces any known secret values in a string before logging or saving reports.
 */
export function redactSecrets(text: string, config: Pick<SonarSweepConfig, "geminiApiKey" | "sonarQubeToken">): string {
  let output = text;
  const secrets = [config.geminiApiKey, config.sonarQubeToken].filter(
    (s): s is string => typeof s === "string" && s.length >= 4
  );

  for (const secret of secrets) {
    output = output.split(secret).join("[REDACTED]");
  }
  return output;
}
