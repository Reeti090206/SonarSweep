import { loadConfig, loadDotEnv, redactSecrets } from "../config.js";
import { fetchSonarQubeIssues } from "../integrations/sonarqube.js";
import { sanitizeLogValue } from "../utils/text.js";

interface QualityGateResponse {
  projectStatus?: {
    status?: string;
    conditions?: Array<{
      metricKey?: string;
      status?: string;
      actualValue?: string;
      errorThreshold?: string;
    }>;
  };
}

/**
 * Queries the real SonarQube Quality Gate status and open issues on main.
 * Never fakes a passing quality gate.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();

  if (!config.sonarQubeToken || !config.sonarQubeProjectKey) {
    console.error("SONARQUBE_TOKEN and SONARQUBE_PROJECT_KEY must be set in .env.");
    process.exitCode = 1;
    return;
  }

  const url = new URL("/api/qualitygates/project_status", config.sonarQubeUrl);
  url.searchParams.set("projectKey", config.sonarQubeProjectKey);

  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.sonarQubeToken}`,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(`Quality Gate API failed with HTTP ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as QualityGateResponse;
    const gateStatus = sanitizeLogValue(data.projectStatus?.status ?? "UNKNOWN");
    const safeProjectKey = sanitizeLogValue(config.sonarQubeProjectKey);
    console.log(`SonarQube Quality Gate (${safeProjectKey}): ${gateStatus}`);

    for (const cond of data.projectStatus?.conditions ?? []) {
      console.log(
        `  - ${sanitizeLogValue(cond.metricKey)}: ${sanitizeLogValue(cond.status)} (actual=${sanitizeLogValue(cond.actualValue)}, threshold=${sanitizeLogValue(cond.errorThreshold)})`
      );
    }

    const issues = await fetchSonarQubeIssues({
      baseUrl: config.sonarQubeUrl,
      token: config.sonarQubeToken,
      projectKey: config.sonarQubeProjectKey,
      organization: config.sonarQubeOrganization
    });

    console.log(`\nOpen SonarQube issues: ${issues.length}`);
    for (const issue of issues.slice(0, 20)) {
      console.log(
        `  - [${sanitizeLogValue(issue.severity)}] [${sanitizeLogValue(issue.category)}] ${sanitizeLogValue(issue.filePath)}:${issue.line ?? "?"} (${sanitizeLogValue(issue.rule)}) - ${sanitizeLogValue(issue.message)}`
      );
    }

    if (data.projectStatus?.status !== "OK") {
      process.exitCode = 1;
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Quality Gate check failed: ${redactSecrets(msg, config)}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Quality Gate check failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
