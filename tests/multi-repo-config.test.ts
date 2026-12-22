import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import type { DiscoveredGitHubRepo } from "../src/integrations/github.js";
import { loadMultiRepoConfigFile, resolveConfiguredRepos } from "../src/multi-repo-config.js";
import { runMultiRepoNightShift } from "../src/orchestrator/multi-repo.js";
import type {
  AggregateSummaryReport,
  RepoJsonReport,
  SonarIssue
} from "../src/types.js";

const SAMPLE_DISCOVERED: DiscoveredGitHubRepo[] = [
  {
    fullName: "owner/repo-alpha",
    owner: "owner",
    repo: "repo-alpha",
    htmlUrl: "https://github.com/owner/repo-alpha",
    defaultBranch: "main",
    isPrivate: false,
    permissions: { pull: true, push: true }
  },
  {
    fullName: "owner/repo-beta",
    owner: "owner",
    repo: "repo-beta",
    htmlUrl: "https://github.com/owner/repo-beta",
    defaultBranch: "main",
    isPrivate: true,
    permissions: { pull: true, push: true }
  },
  {
    fullName: "owner/repo-gamma",
    owner: "owner",
    repo: "repo-gamma",
    htmlUrl: "https://github.com/owner/repo-gamma",
    defaultBranch: "main",
    isPrivate: false,
    permissions: { pull: true, push: false }
  }
];

describe("Multi-repository configuration & consolidated JSON reports", () => {
  it("supports single, selected (2+ repos), and all modes with private repo controls", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-mrcfg-"));
    try {
      const cfgPath = path.join(tmpDir, "sonarsweep.repos.json");

      writeFileSync(
        cfgPath,
        JSON.stringify({
          mode: "selected",
          allowPrivate: true,
          durationMinutes: 15,
          maxConcurrency: 2,
          repositories: [
            { fullName: "owner/repo-alpha", sonarQubeProjectKey: "owner_repo-alpha" },
            { url: "https://github.com/owner/repo-beta" }
          ]
        }),
        "utf8"
      );
      const selectedCfg = loadMultiRepoConfigFile(cfgPath);
      const selected = resolveConfiguredRepos(selectedCfg, SAMPLE_DISCOVERED);
      assert.equal(selected.length, 2);
      assert.equal(selected[0].sonarQubeProjectKey, "owner_repo-alpha");
      assert.equal(selected[1].fullName, "owner/repo-beta");

      const single = resolveConfiguredRepos({ ...selectedCfg, mode: "single" }, SAMPLE_DISCOVERED);
      assert.equal(single.length, 1);
      assert.equal(single[0].fullName, "owner/repo-alpha");

      const allPublicOnly = resolveConfiguredRepos(
        { ...selectedCfg, mode: "all", allowPrivate: false },
        SAMPLE_DISCOVERED
      );
      assert.deepEqual(
        allPublicOnly.map((r) => r.fullName),
        ["owner/repo-alpha", "owner/repo-gamma"]
      );

      assert.throws(() =>
        resolveConfiguredRepos({ ...selectedCfg, mode: "selected", allowPrivate: false }, SAMPLE_DISCOVERED)
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("scans two repositories, generates consolidated & per-repo JSON reports, and resumes cleanly", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-mrrun-"));
    try {
      const repoA = path.join(tmpDir, "repo-a");
      const repoB = path.join(tmpDir, "repo-b");
      mkdirSync(path.join(repoA, "src"), { recursive: true });
      mkdirSync(path.join(repoB, "src"), { recursive: true });
      writeFileSync(path.join(repoA, "src", "app.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(path.join(repoB, "src", "auth.ts"), "export const b = 2;\n", "utf8");

      const baseConfig = loadConfig({}, tmpDir);
      const issueA: SonarIssue = {
        key: "BUG-A1",
        rule: "typescript:S1",
        category: "BUG",
        severity: "CRITICAL",
        message: "Null dereference",
        filePath: "src/app.ts",
        line: 1,
        status: "OPEN"
      };
      const issueB: SonarIssue = {
        key: "VULN-B1",
        rule: "typescript:S2",
        category: "VULNERABILITY",
        severity: "MAJOR",
        message: "Unsanitized input",
        filePath: "src/auth.ts",
        line: 1,
        status: "OPEN"
      };

      const targets = [
        {
          fullName: "owner/repo-alpha",
          owner: "owner",
          repo: "repo-alpha",
          htmlUrl: "https://github.com/owner/repo-alpha",
          defaultBranch: "main",
          sonarQubeProjectKey: "owner_repo-alpha"
        },
        {
          fullName: "owner/repo-beta",
          owner: "owner",
          repo: "repo-beta",
          htmlUrl: "https://github.com/owner/repo-beta",
          defaultBranch: "main",
          sonarQubeProjectKey: "owner_repo-beta"
        }
      ];

      let scanCalls = 0;
      const result = await runMultiRepoNightShift({
        config: { ...baseConfig, competitionMode: false, runDurationMinutes: 10 },
        repos: targets,
        runId: "multi-test-two-repos",
        multiRepoBaseDir: path.join(tmpDir, "multi-repo"),
        maxConcurrency: 1,
        prepareRepoCheckout: async (repo) => (repo.repo === "repo-alpha" ? repoA : repoB),
        fetchIssuesForRepo: async (repo) => {
          scanCalls += 1;
          return repo.repo === "repo-alpha" ? [issueA] : [issueB];
        },
        fetchQualityGateForRepo: async (repo) => ({
          projectKey: repo.sonarQubeProjectKey ?? repo.fullName,
          status: repo.repo === "repo-alpha" ? "OK" : "ERROR",
          conditions: []
        }),
        runModel: async (_agent, prompt) => {
          if (prompt.includes("Categorize")) {
            return JSON.stringify({
              summary: "Triaged",
              issues: [{ key: prompt.includes("BUG-A1") ? "BUG-A1" : "VULN-B1", category: prompt.includes("BUG-A1") ? "BUG" : "VULNERABILITY", severity: prompt.includes("BUG-A1") ? "CRITICAL" : "MAJOR", priorityScore: 90, duplicateOf: null }]
            });
          }
          return JSON.stringify({
            issueKey: prompt.includes("BUG-A1") ? "BUG-A1" : "VULN-B1",
            rootCause: "Test",
            summary: "Fix",
            targetFiles: [prompt.includes("BUG-A1") ? "src/app.ts" : "src/auth.ts"],
            proposedChanges: ["Guard"],
            riskLevel: "low",
            safeToAutoApply: true,
            requiresHumanApproval: false,
            reason: "Safe"
          });
        },
        gitRunner: async () => "",
        tirionExecutor: async () => ({ sessionId: "tirion-1", exitCode: 0, stdout: "ok", stderr: "", status: "succeeded" }),
        testRunner: async () => ({ passed: true, exitCode: 0, stdout: "ok", stderr: "" })
      });

      assert.equal(scanCalls, 2);
      assert.equal(result.summary.totalRepositoriesSelected, 2);
      assert.equal(result.summary.repositoriesCompleted, 2);
      assert.equal(result.summary.totalIssues, 2);
      assert.deepEqual(result.summary.severityCounts, { critical: 1, high: 1, medium: 0, low: 0 });
      assert.deepEqual(result.summary.findingsByCategory, { security: 1, reliability: 1, maintainability: 0 });
      assert.equal(result.summary.repositories?.length, 2);
      assert.equal(result.summary.repositories?.[0].reportStatus, "PASS");
      assert.equal(result.summary.repositories?.[1].reportStatus, "FAIL");

      const summaryDisk = JSON.parse(readFileSync(result.summaryFilePath, "utf8")) as AggregateSummaryReport;
      assert.equal(summaryDisk.runId, "multi-test-two-repos");

      const repoAReport = JSON.parse(
        readFileSync(path.join(result.runDir, "repos", "owner--repo-alpha.json"), "utf8")
      ) as RepoJsonReport;
      assert.equal(repoAReport.reportStatus, "PASS");
      assert.equal(repoAReport.totalIssues, 1);
      assert.equal(repoAReport.issues[0].filePath, "src/app.ts");
      assert.equal(repoAReport.issues[0].line, 1);

      // Resuming an already-completed two-repo run must not re-scan completed repos
      const resumed = await runMultiRepoNightShift({
        config: { ...baseConfig, competitionMode: false, runDurationMinutes: 10 },
        repos: targets,
        runId: "multi-test-two-repos",
        resume: true,
        multiRepoBaseDir: path.join(tmpDir, "multi-repo"),
        fetchIssuesForRepo: async () => {
          scanCalls += 1;
          return [];
        }
      });
      assert.equal(scanCalls, 2);
      assert.equal(resumed.summary.repositoriesCompleted, 2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
