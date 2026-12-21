import { loadConfig, loadDotEnv, redactSecrets } from "../config.js";
import { getRepositoryInfo } from "../integrations/github.js";
import { fetchSonarQubeIssues } from "../integrations/sonarqube.js";

/**
 * Live read-only check for SonarQube Cloud and GitHub credentials.
 * Never fakes results when credentials are missing.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  let hadFailure = false;

  console.log("=== SonarQube Cloud Check ===");
  if (!config.sonarQubeToken || !config.sonarQubeProjectKey) {
    console.log("Skipped/Not configured: set SONARQUBE_TOKEN and SONARQUBE_PROJECT_KEY in .env.");
    hadFailure = true;
  } else {
    try {
      const issues = await fetchSonarQubeIssues({
        baseUrl: config.sonarQubeUrl,
        token: config.sonarQubeToken,
        projectKey: config.sonarQubeProjectKey,
        organization: config.sonarQubeOrganization
      });
      console.log(`Connected to ${config.sonarQubeUrl}. Open issues fetched: ${issues.length}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`SonarQube check failed: ${redactSecrets(msg, config)}`);
      hadFailure = true;
    }
  }

  console.log("\n=== GitHub Check ===");
  if (!config.githubToken || !config.githubOwner || !config.githubRepo) {
    console.log("Skipped/Not configured: set GITHUB_TOKEN, GITHUB_OWNER, and GITHUB_REPO in .env.");
    hadFailure = true;
  } else {
    try {
      const repo = await getRepositoryInfo({
        token: config.githubToken,
        owner: config.githubOwner,
        repo: config.githubRepo
      });
      console.log(`Connected to ${repo.fullName} (default branch: ${repo.defaultBranch}, private: ${repo.isPrivate})`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`GitHub check failed: ${redactSecrets(msg, config)}`);
      hadFailure = true;
    }
  }

  if (hadFailure) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Integration check failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
