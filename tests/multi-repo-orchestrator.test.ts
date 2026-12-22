import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { discoverAccessibleRepositories } from "../src/integrations/github.js";
import { loadMultiRepoRunState, runMultiRepoNightShift } from "../src/orchestrator/multi-repo.js";
import type { RepoScanTarget, SonarIssue } from "../src/types.js";
import { TransientNetworkError, withExponentialBackoff } from "../src/utils/retry.js";

function makeTempRepo(root: string, name: string): RepoScanTarget {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "index.ts"), `export const repo = "${name}";\n`);
  return {
    fullName: `dev/${name}`,
    owner: "dev",
    repo: name,
    htmlUrl: `https://github.com/dev/${name}`,
    defaultBranch: "main",
    sonarQubeProjectKey: `dev_${name}`,
    localPath: dir
  };
}

describe("Section F: Multi-Repository Scanning, Reports, Rate Limits & Recovery", () => {
  it("discovers accessible public & private repos and handles HTTP 429 rate limits + transient network failures", async () => {
    let attempts = 0;
    const repos = await discoverAccessibleRepositories(
      { token: "ghp_test_token", baseDelayMs: 5, maxRetries: 3 },
      async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("Rate limited", {
            status: 429,
            headers: { "retry-after": "0" }
          });
        }
        if (attempts === 2) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(
          JSON.stringify([
            {
              full_name: "dev/alpha",
              name: "alpha",
              owner: { login: "dev" },
              html_url: "https://github.com/dev/alpha",
              clone_url: "https://github.com/dev/alpha.git",
              default_branch: "main",
              private: false,
              permissions: { admin: true, push: true, pull: true }
            },
            {
              full_name: "dev/private-beta",
              name: "private-beta",
              owner: { login: "dev" },
              html_url: "https://github.com/dev/private-beta",
              clone_url: "https://github.com/dev/private-beta.git",
              default_branch: "main",
              private: true,
              permissions: { admin: false, push: true, pull: true }
            }
          ]),
          { status: 200 }
        );
      }
    );

    assert.equal(attempts, 3);
    assert.equal(repos.length, 2);
    assert.equal(repos[1].isPrivate, true);

    let netAttempts = 0;
    const recovered = await withExponentialBackoff(
      async () => {
        netAttempts += 1;
        if (netAttempts < 2) throw new TransientNetworkError("ECONNRESET");
        return "ok";
      },
      { baseDelayMs: 5, maxRetries: 2 }
    );
    assert.equal(recovered, "ok");
    assert.equal(netAttempts, 2);
  });

  it("scans 1 repo, multiple repos, all repos, isolates repo failure, and writes per-repo + summary.json", async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-mr-"));
    const baseDir = path.join(tempRoot, "runs", "multi-repo");

    try {
      const repoA = makeTempRepo(tempRoot, "alpha");
      const repoB = makeTempRepo(tempRoot, "beta");
      const repoC = makeTempRepo(tempRoot, "broken");

      const config = loadConfig({
        RUN_DURATION_MINUTES: "30",
        SONARSWEEP_MAX_CONCURRENCY: "2"
      });

      const issueA: SonarIssue = {
        key: "A-1",
        rule: "typescript:S100",
        category: "BUG",
        severity: "MAJOR",
        message: "Fix alpha bug",
        filePath: "src/index.ts",
        line: 1,
        status: "OPEN"
      };
      const issueB: SonarIssue = {
        key: "B-1",
        rule: "typescript:S2068",
        category: "VULNERABILITY",
        severity: "CRITICAL",
        message: "Security issue in beta",
        filePath: "src/index.ts",
        line: 1,
        status: "OPEN"
      };

      // 1. Scan one repository
      const single = await runMultiRepoNightShift({
        config,
        repos: [repoA],
        runId: "run-single",
        multiRepoBaseDir: baseDir,
        fetchIssuesForRepo: async () => [issueA],
        fetchQualityGateForRepo: async () => ({ status: "OK", conditions: [] }),
        runModel: async (agentDef) =>
          agentDef.spec.name === "Sonar Scout"
            ? JSON.stringify({ summary: "1 bug", rationales: { "A-1": "Fixable" } })
            : JSON.stringify({
                rootCause: "Bug",
                summary: "Fix index.ts",
                riskLevel: "low",
                safeToAutomate: true,
                steps: ["Update src/index.ts"],
                testCommand: "npm test"
              }),
        gitRunner: async (args) => {
          if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
          if (args[0] === "status") return { stdout: "M src/index.ts", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        tirionExecutor: async () => ({
          sessionId: "s-1",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          status: "succeeded"
        }),
        testRunner: async () => ({ passed: true, output: "ok" })
      });

      assert.equal(single.summary.totalRepositoriesSelected, 1);
      assert.equal(single.summary.repositoriesCompleted, 1);
      assert.equal(existsSync(single.summaryFilePath), true);
      assert.equal(existsSync(path.join(single.runDir, "repos", "dev--alpha.json")), true);

      // 2. Scan multiple repositories with one simulated failure (repoC fails, repoA & repoB succeed)
      const multi = await runMultiRepoNightShift({
        config,
        repos: [repoA, repoB, repoC],
        runId: "run-multi-fail",
        multiRepoBaseDir: baseDir,
        fetchIssuesForRepo: async (r) => {
          if (r.repo === "broken") throw new Error("Simulated repository clone/API failure");
          return r.repo === "alpha" ? [issueA] : [issueB];
        },
        fetchQualityGateForRepo: async () => ({ status: "OK", conditions: [] }),
        runModel: async (agentDef) =>
          agentDef.spec.name === "Sonar Scout"
            ? JSON.stringify({ summary: "triaged", rationales: {} })
            : JSON.stringify({
                rootCause: "Issue",
                summary: "Fix index.ts",
                riskLevel: "low",
                safeToAutomate: true,
                steps: ["Update src/index.ts"],
                testCommand: "npm test"
              }),
        gitRunner: async (args) => {
          if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
          if (args[0] === "status") return { stdout: "M src/index.ts", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        tirionExecutor: async () => ({
          sessionId: "s-2",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          status: "succeeded"
        }),
        testRunner: async () => ({ passed: true, output: "ok" })
      });

      assert.equal(multi.summary.totalRepositoriesSelected, 3);
      assert.equal(multi.summary.repositoriesCompleted, 2);
      assert.equal(multi.summary.repositoriesFailed, 1);
      assert.equal(multi.summary.totalBugsFound, 1);
      assert.equal(multi.summary.totalVulnerabilitiesFound, 1);
      assert.equal(multi.summary.issuesBySeverity.MAJOR, 1);
      assert.equal(multi.summary.issuesBySeverity.CRITICAL, 1);
      assert.equal(multi.summary.qualityGateResults["dev/alpha"], "OK");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("recovers interrupted multi-repo runs without repeating completed repos or duplicating reports", async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-mr-resume-"));
    const baseDir = path.join(tempRoot, "runs", "multi-repo");

    try {
      const repoA = makeTempRepo(tempRoot, "alpha");
      const repoB = makeTempRepo(tempRoot, "beta");

      const config = loadConfig({
        RUN_DURATION_MINUTES: "30",
        SONARSWEEP_MAX_CONCURRENCY: "1"
      });

      const controller = new AbortController();
      const processedOrder: string[] = [];

      // Simulate interruption right after repoA finishes
      const interrupted = await runMultiRepoNightShift({
        config,
        repos: [repoA, repoB],
        runId: "run-interrupt",
        multiRepoBaseDir: baseDir,
        signal: controller.signal,
        fetchIssuesForRepo: async (r) => {
          processedOrder.push(`run1:${r.fullName}`);
          if (r.repo === "alpha") {
            controller.abort();
          }
          return [];
        },
        fetchQualityGateForRepo: async () => ({ status: "OK", conditions: [] }),
        runModel: async () => JSON.stringify({ summary: "ok", rationales: {} })
      });

      assert.equal(interrupted.state.status, "stopped");
      assert.deepEqual(interrupted.state.completedRepos, ["dev/alpha"]);
      assert.deepEqual(interrupted.state.pendingRepos, ["dev/beta"]);

      // Resume: repoA must NOT be repeated; only repoB runs
      const resumed = await runMultiRepoNightShift({
        config,
        repos: [repoA, repoB],
        runId: "run-interrupt",
        resume: true,
        multiRepoBaseDir: baseDir,
        fetchIssuesForRepo: async (r) => {
          processedOrder.push(`run2:${r.fullName}`);
          return [];
        },
        fetchQualityGateForRepo: async () => ({ status: "OK", conditions: [] }),
        runModel: async () => JSON.stringify({ summary: "ok", rationales: {} })
      });

      assert.equal(resumed.state.status, "completed");
      assert.deepEqual(resumed.state.completedRepos, ["dev/alpha", "dev/beta"]);
      assert.deepEqual(resumed.state.pendingRepos, []);
      assert.equal(resumed.state.recoveryEvents, 1);
      assert.equal(processedOrder.includes("run2:dev/alpha"), false);
      assert.equal(processedOrder.includes("run2:dev/beta"), true);

      const savedState = loadMultiRepoRunState(resumed.runDir)!;
      assert.equal(savedState.recoveryEvents, 1);
      const eventsLog = readFileSync(path.join(resumed.runDir, `${resumed.runId}.jsonl`), "utf8");
      assert.ok(eventsLog.includes('"status":"recovered"'));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("supports multi-repo unlimited competition mode across multiple cycles until manual stop", async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-mr-comp-"));
    const baseDir = path.join(tempRoot, "runs", "multi-repo");

    try {
      const repoA = makeTempRepo(tempRoot, "alpha");
      const config = loadConfig({
        COMPETITION_MODE: "true",
        SONARSWEEP_POLL_INTERVAL_MS: "15"
      });

      const controller = new AbortController();
      let scanCalls = 0;

      const result = await runMultiRepoNightShift({
        config,
        repos: [repoA],
        runId: "run-comp",
        pollIntervalMs: 15,
        multiRepoBaseDir: baseDir,
        signal: controller.signal,
        fetchIssuesForRepo: async () => {
          scanCalls += 1;
          if (scanCalls >= 2) {
            controller.abort();
          }
          return [];
        },
        fetchQualityGateForRepo: async () => ({ status: "OK", conditions: [] }),
        runModel: async () => JSON.stringify({ summary: "ok", rationales: {} })
      });

      assert.equal(scanCalls, 2);
      assert.equal(result.summary.executionMode, "competition");
      assert.equal(result.summary.configuredDurationMinutes, null);
      assert.equal(result.summary.reachedSixHours, false);
      assert.equal(result.summary.cyclesExecuted, 2);
      assert.equal(result.state.expiresAt, undefined);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
