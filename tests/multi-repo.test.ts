import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { parseGitHubRepoUrl } from "../src/integrations/github.js";
import { runNightShift } from "../src/orchestrator/night-shift.js";
import type { SonarIssue } from "../src/types.js";

describe("Multi-Repository & Multi-User Reusability", () => {
  it("parses GitHub repository URLs (HTTPS, .git, SSH) and rejects invalid URLs", () => {
    assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/billing-api"), {
      owner: "acme",
      repo: "billing-api"
    });
    assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/billing-api.git"), {
      owner: "acme",
      repo: "billing-api"
    });
    assert.deepEqual(parseGitHubRepoUrl("git@github.com:acme/private-service.git"), {
      owner: "acme",
      repo: "private-service"
    });
    assert.throws(() => parseGitHubRepoUrl("not-a-url"), /Invalid GITHUB_REPO_URL/);
  });

  it("isolates runs, state, and reports per user/repository so data never mixes", () => {
    const configA = loadConfig({
      GITHUB_REPO_URL: "https://github.com/alice/orders-service",
      SONARQUBE_PROJECT_KEY: "alice_orders-service"
    });
    const configB = loadConfig({
      GITHUB_REPO_URL: "https://github.com/bob/private-payments",
      SONARQUBE_PROJECT_KEY: "bob_private-payments"
    });

    assert.notEqual(configA.workspaceSlug, configB.workspaceSlug);
    assert.notEqual(configA.runsDir, configB.runsDir);
    assert.notEqual(configA.storageDir, configB.storageDir);
    assert.notEqual(configA.reportsDir, configB.reportsDir);
    assert.ok(configA.runsDir.endsWith(path.join("runs", "alice-orders-service")));
    assert.ok(configB.runsDir.endsWith(path.join("runs", "bob-private-payments")));
  });

  it("runs end-to-end against a second independent sample repository", async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-second-repo-"));
    const secondRepoDir = path.join(tempRoot, "inventory-service");
    const runsDir = path.join(tempRoot, "runs", "otherdev-inventory-service");
    const reportsDir = path.join(tempRoot, "reports", "otherdev-inventory-service");

    try {
      mkdirSync(path.join(secondRepoDir, "app"), { recursive: true });
      writeFileSync(
        path.join(secondRepoDir, "app", "inventory.js"),
        "export function restock(count, add) { return count + add; }\n"
      );

      const baseConfig = loadConfig({
        GITHUB_REPO_URL: "https://github.com/otherdev/inventory-service",
        SONARQUBE_URL: "https://sonarcloud.io",
        SONARQUBE_PROJECT_KEY: "otherdev_inventory-service",
        SONARSWEEP_TARGET_REPO: secondRepoDir,
        SONARSWEEP_BASE_BRANCH: "develop",
        SONARSWEEP_TEST_COMMAND: "node --test",
        RUN_DURATION_MINUTES: "30"
      });

      assert.equal(baseConfig.githubOwner, "otherdev");
      assert.equal(baseConfig.githubRepo, "inventory-service");
      assert.equal(baseConfig.runDurationMinutes, 30);
      assert.equal(baseConfig.baseBranch, "develop");
      assert.equal(baseConfig.testCommand, "node --test");

      const config = {
        ...baseConfig,
        runsDir,
        reportsDir,
        storageDir: path.join(runsDir, "state")
      };

      const issues: SonarIssue[] = [
        {
          key: "INV-404",
          rule: "javascript:S1854",
          category: "BUG",
          severity: "MAJOR",
          message: "Validate non-negative restock quantity.",
          filePath: "app/inventory.js",
          line: 1,
          status: "OPEN"
        }
      ];

      const summary = await runNightShift({
        config,
        fetchIssues: async () => issues,
        runModel: async (agentDef) => {
          if (agentDef.spec.name === "Sonar Scout") {
            return JSON.stringify({
              summary: "1 issue in inventory-service",
              rationales: { "INV-404": "Needs validation" }
            });
          }
          return JSON.stringify({
            rootCause: "Missing input validation",
            summary: "Guard negative restock count",
            riskLevel: "low",
            safeToAutomate: true,
            steps: ["Check count >= 0 in app/inventory.js"],
            testCommand: "node --test"
          });
        },
        gitRunner: async (args) => {
          if (args[0] === "rev-parse") return { stdout: "develop", stderr: "" };
          if (args[0] === "status") return { stdout: "M app/inventory.js", stderr: "" };
          if (args[0] === "diff") return { stdout: "app/inventory.js | 2 ++", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        tirionExecutor: async () => ({
          sessionId: "sub-inv-1",
          exitCode: 0,
          stdout: "Fixed",
          stderr: "",
          status: "succeeded"
        }),
        testRunner: async () => ({ passed: true, output: "1 passed" })
      });

      assert.equal(summary.outcomes.length, 1);
      assert.equal(summary.outcomes[0].status, "fixed");
      assert.equal(summary.outcomes[0].branchName, "sonarsweep/inv-404");
      assert.equal(existsSync(summary.reportPath), true);
      assert.ok(readFileSync(summary.reportPath, "utf8").includes("INV-404"));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
