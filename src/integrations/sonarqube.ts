import { parseRetryAfterMs, RateLimitError, TransientNetworkError, withExponentialBackoff } from "../utils/retry.js";
import type { IssueCategory, IssueSeverity, SonarIssue } from "../types.js";

export interface SonarQubeClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly projectKey?: string;
  readonly organization?: string;
  readonly pageSize?: number;
}

interface RawSonarQubeIssue {
  key?: string;
  rule?: string;
  type?: string;
  severity?: string;
  message?: string;
  component?: string;
  line?: number;
  effort?: string;
  status?: string;
}

interface RawSonarQubeResponse {
  issues?: RawSonarQubeIssue[];
}

function normalizeCategory(rawType: string | undefined): IssueCategory {
  if (rawType === "BUG" || rawType === "VULNERABILITY" || rawType === "CODE_SMELL") {
    return rawType;
  }
  return "CODE_SMELL";
}

function normalizeSeverity(rawSeverity: string | undefined): IssueSeverity {
  if (
    rawSeverity === "BLOCKER" ||
    rawSeverity === "CRITICAL" ||
    rawSeverity === "MAJOR" ||
    rawSeverity === "MINOR" ||
    rawSeverity === "INFO"
  ) {
    return rawSeverity;
  }
  return "MAJOR";
}

/**
 * SonarQube returns component keys like "my-project:src/app.ts".
 * This extracts the relative file path after the colon.
 */
export function extractFilePathFromComponent(component: string | undefined): string {
  if (!component) {
    return "unknown";
  }
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

/**
 * Fetches open issues from the official SonarQube /api/issues/search endpoint.
 */
export async function fetchSonarQubeIssues(
  options: SonarQubeClientOptions,
  fetchImpl: typeof fetch = fetch
): Promise<SonarIssue[]> {
  if (!options.projectKey) {
    throw new Error("SONARQUBE_PROJECT_KEY is required to fetch issues from SonarQube.");
  }
  if (!options.token) {
    throw new Error("SONARQUBE_TOKEN is required to authenticate with SonarQube.");
  }

  const url = new URL("/api/issues/search", options.baseUrl);
  url.searchParams.set("componentKeys", options.projectKey);
  url.searchParams.set("resolved", "false");
  url.searchParams.set("ps", String(options.pageSize ?? 50));
  if (options.organization) {
    url.searchParams.set("organization", options.organization);
  }

  const authHeader = `Bearer ${options.token}`;
  const payload = await withExponentialBackoff(
    async () => {
      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Authorization: authHeader,
          Accept: "application/json"
        }
      });

      if (response.status === 429) {
        const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new RateLimitError("SonarQube API rate limit reached (HTTP 429).", retryAfter);
      }
      if (response.status >= 500) {
        throw new TransientNetworkError(`SonarQube temporary error (HTTP ${response.status}).`);
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `SonarQube authentication failed (HTTP ${response.status}). Check SONARQUBE_TOKEN and project permissions.`
        );
      }
      if (response.status === 404) {
        throw new Error(
          `SonarQube project not found (HTTP 404). Check SONARQUBE_PROJECT_KEY (${options.projectKey}) and SONARQUBE_ORGANIZATION.`
        );
      }
      if (!response.ok) {
        throw new Error(`SonarQube API request failed with status ${response.status} ${response.statusText}`);
      }

      return (await response.json()) as RawSonarQubeResponse;
    },
    { maxRetries: 3, baseDelayMs: 250 }
  );
  const rawIssues = payload.issues ?? [];

  return rawIssues
    .filter((item): item is RawSonarQubeIssue & { key: string } => typeof item.key === "string" && item.key.length > 0)
    .map((item) => ({
      key: item.key,
      rule: item.rule ?? "unknown-rule",
      category: normalizeCategory(item.type),
      severity: normalizeSeverity(item.severity),
      message: item.message ?? "No description provided",
      filePath: extractFilePathFromComponent(item.component),
      line: item.line,
      effort: item.effort,
      status: item.status ?? "OPEN"
    }));
}

export interface SonarQubeQualityGateResult {
  readonly status: "OK" | "ERROR" | "WARN" | "UNKNOWN" | "UNAVAILABLE";
  readonly conditions: readonly {
    readonly metricKey: string;
    readonly status: string;
    readonly actualValue?: string;
    readonly errorThreshold?: string;
  }[];
  readonly error?: string;
}

/**
 * Fetches the SonarQube quality gate status for a project without fabricating results.
 */
export async function fetchSonarQubeQualityGate(
  options: Pick<SonarQubeClientOptions, "baseUrl" | "token" | "projectKey">,
  fetchImpl: typeof fetch = fetch
): Promise<SonarQubeQualityGateResult> {
  if (!options.token || !options.projectKey) {
    return {
      status: "UNAVAILABLE",
      conditions: [],
      error: "SONARQUBE_TOKEN or SONARQUBE_PROJECT_KEY not configured."
    };
  }

  const url = new URL("/api/qualitygates/project_status", options.baseUrl);
  url.searchParams.set("projectKey", options.projectKey);

  try {
    const response = await withExponentialBackoff(
      async () => {
        const res = await fetchImpl(url.toString(), {
          method: "GET",
          headers: {
            Authorization: `Bearer ${options.token}`,
            Accept: "application/json"
          }
        });
        if (res.status === 429) {
          throw new RateLimitError("SonarQube quality gate rate limited (HTTP 429).", parseRetryAfterMs(res.headers.get("retry-after")));
        }
        if (res.status >= 500) {
          throw new TransientNetworkError(`SonarQube temporary error (HTTP ${res.status}).`);
        }
        return res;
      },
      { maxRetries: 2, baseDelayMs: 250 }
    );

    if (!response.ok) {
      return {
        status: "UNAVAILABLE",
        conditions: [],
        error: `HTTP ${response.status} ${response.statusText}`
      };
    }

    const data = (await response.json()) as {
      projectStatus?: {
        status?: string;
        conditions?: Array<{
          metricKey?: string;
          status?: string;
          actualValue?: string;
          errorThreshold?: string;
        }>;
      };
    };

    const rawStatus = data.projectStatus?.status;
    const status =
      rawStatus === "OK" || rawStatus === "ERROR" || rawStatus === "WARN" ? rawStatus : "UNKNOWN";

    return {
      status,
      conditions: (data.projectStatus?.conditions ?? []).map((c) => ({
        metricKey: c.metricKey ?? "unknown",
        status: c.status ?? "UNKNOWN",
        actualValue: c.actualValue,
        errorThreshold: c.errorThreshold
      }))
    };
  } catch (error) {
    return {
      status: "UNAVAILABLE",
      conditions: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
