import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { requestNightShiftStop, resumeNightShift, runNightShiftSession } from "../src/orchestrator/night-shift.js";
import type { SonarIssue } from "../src/types.js";

describe("Phase 7: Night Shift autonomous session (accelerated test)", () => {
  it("runs scheduled cycles, retries transient failures, stops gracefully, and writes full logs + report", async () => {
    const tempWorkspace = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-session-"));
    const repoDir = path.join(tempWorkspace, "repo");
    const runsDir = path.join(tempWorkspace, "runs");
    const reportsDir = path.join(tempWorkspace, "reports");

    try {
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      writeFileSync(path.join(repoDir, "src", "service.ts"), "export const ok = true;\n");

      const baseConfig = loadConfig({
        SONARSWEEP_TARGET_REPO: repoDir,
        SONARSWEEP_SESSION_MS: "5000",
        SONARSWEEP_POLL_INTERVAL_MS: "30",
        SONARSWEEP_MAX_RETRIES: "2"
      });
      const config = {
        ...baseConfig,
        runsDir,
        reportsDir,
        storageDir: path.join(runsDir, "state")
      };

      const issues: SonarIssue[] = [
        {
          key: "NS-1",
          rule: "typescript:S100",
          category: "BUG",
          severity: "MAJOR",
          message: "Transient test issue",
          filePath: "src/service.ts",
          line: 1,
          status: "OPEN"
        }
      ];

      let tirionAttempts = 0;
      let cycleSeen = 0;

      const summary = await runNightShiftSession({
        config,
        pollIntervalMs: 25,
        maxCycles: 3,
        fetchIssues: async () => {
          cycleSeen += 1;
          if (cycleSeen === 2) {
            requestNightShiftStop(config.storageDir);
          }
          return issues;
        },
        runModel: async (agentDef) => {
          if (agentDef.spec.name === "Sonar Scout") {
            return JSON.stringify({
              summary: "1 issue triaged",
              rationales: { "NS-1": "Fixable bug" }
            });
          }
          return JSON.stringify({
            rootCause: "Minor bug",
            summary: "Fix service.ts",
            riskLevel: "low",
            safeToAutomate: true,
            steps: ["Update src/service.ts"],
            testCommand: "npm test"
          });
        },
        gitRunner: async (args) => {
          if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
          if (args[0] === "status") return { stdout: "M src/service.ts", stderr: "" };
          if (args[0] === "diff") return { stdout: "src/service.ts | 1 +", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        tirionExecutor: async () => {
          tirionAttempts += 1;
          if (tirionAttempts === 1) {
            // Transient failure on first attempt -> should retry and succeed on second attempt!
            return {
              sessionId: "sub-fail-1",
              exitCode: 75,
              stdout: "",
              stderr: "Transient connection error",
              status: "failed"
            };
          }
          return {
            sessionId: "sub-ok-2",
            exitCode: 0,
            stdout: "Applied fix",
            stderr: "",
            status: "succeeded"
          };
        },
        testRunner: async () => ({ passed: true, output: "ok" })
      });

      assert.equal(summary.stoppedReason, "graceful_stop");
      assert.equal(summary.cyclesExecuted, 2);
      assert.equal(summary.totalOutcomes.length, 1);
      assert.equal(summary.totalOutcomes[0].status, "fixed");
      assert.ok(summary.startedAt);
      assert.ok(summary.endedAt);
      assert.ok(summary.configuredDurationMinutes >= 1);

      assert.equal(existsSync(summary.logFilePath), true);
      const logLines = readFileSync(summary.logFilePath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(logLines.length >= 3);
      for (const entry of logLines) {
        assert.ok(entry.sessionId);
        assert.ok(entry.timestamp);
        assert.ok(entry.agentName);
        assert.ok(entry.taskId);
        assert.ok(entry.stage);
        assert.ok(entry.status);
      }

      assert.equal(existsSync(summary.reportPath), true);
      const report = readFileSync(summary.reportPath, "utf8");
      for (const heading of [
        "Issues discovered:",
        "Issues analysed:",
        "Fixes proposed:",
        "Fixes completed:",
        "Tests passed:",
        "Tests failed:",
        "Pending human approvals:",
        "Recovery events:",
        "Total Execution Time:"
      ]) {
        assert.ok(report.includes(heading), `Expected report to include ${heading}`);
      }
    } finally {
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });

  it("stops starting new work when configured duration expires and prevents resume from restarting completed runs", async () => {
    const tempWorkspace = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-duration-"));
    const repoDir = path.join(tempWorkspace, "repo");
    const runsDir = path.join(tempWorkspace, "runs");
    const reportsDir = path.join(tempWorkspace, "reports");

    try {
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      writeFileSync(path.join(repoDir, "src", "service.ts"), "export const ok = true;\n");

      const baseConfig = loadConfig({
        SONARSWEEP_TARGET_REPO: repoDir,
        SONARSWEEP_SESSION_MS: "150",
        SONARSWEEP_POLL_INTERVAL_MS: "100",
        SHUTDOWN_TIMEOUT_MS: "5000"
      });
      const config = {
        ...baseConfig,
        runsDir,
        reportsDir,
        storageDir: path.join(runsDir, "state")
      };

      const summary = await runNightShiftSession({
        config,
        pollIntervalMs: 100,
        fetchIssues: async () => [],
        runModel: async () => JSON.stringify({ summary: "No issues", rationales: {} })
      });

      assert.equal(summary.stoppedReason, "session_expired");
      assert.ok(summary.startedAt);
      assert.ok(summary.endedAt);

      const logText = readFileSync(summary.logFilePath, "utf8");
      assert.ok(logText.includes("mode: testing/1 min"));
      assert.ok(logText.includes("Start:"));
      assert.ok(logText.includes("End:"));

      // Calling resume on an already-completed session must not restart it
      const resumed = await resumeNightShift({
        config,
        fetchIssues: async () => {
          throw new Error("Should not fetch issues when session is already completed.");
        }
      });
      assert.equal(resumed.stoppedReason, "already_completed");
      assert.equal(resumed.outcomes.length, 0);
    } finally {
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });

  it("runs unlimited competition mode continuously across cycles until manual stop without faking 6h", async () => {
    const tempWorkspace = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-comp-"));
    const repoDir = path.join(tempWorkspace, "repo");
    const runsDir = path.join(tempWorkspace, "runs");
    const reportsDir = path.join(tempWorkspace, "reports");

    try {
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      writeFileSync(path.join(repoDir, "src", "service.ts"), "export const ok = true;\n");

      const baseConfig = loadConfig({
        COMPETITION_MODE: "true",
        SONARSWEEP_TARGET_REPO: repoDir,
        SONARSWEEP_POLL_INTERVAL_MS: "20"
      });
      const config = {
        ...baseConfig,
        runsDir,
        reportsDir,
        storageDir: path.join(runsDir, "state")
      };

      let cycles = 0;
      const summary = await runNightShiftSession({
        config,
        pollIntervalMs: 20,
        fetchIssues: async () => {
          cycles += 1;
          if (cycles === 3) {
            requestNightShiftStop(config.storageDir);
          }
          return [];
        },
        runModel: async () => JSON.stringify({ summary: "No issues", rationales: {} })
      });

      assert.equal(summary.executionMode, "competition");
      assert.equal(summary.configuredDurationMinutes, null);
      assert.equal(summary.stoppedReason, "graceful_stop");
      assert.equal(summary.cyclesExecuted, 3);
      assert.equal(summary.reachedSixHours, false);
    } finally {
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });

  it("does not count failed cycles as successful and continues competition mode after model failure", async () => {
    const tempWorkspace = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-fail-cycle-"));
    const repoDir = path.join(tempWorkspace, "repo");
    const runsDir = path.join(tempWorkspace, "runs");
    const reportsDir = path.join(tempWorkspace, "reports");

    try {
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      writeFileSync(path.join(repoDir, "src", "service.ts"), "export const ok = true;\n");

      const baseConfig = loadConfig({
        COMPETITION_MODE: "true",
        SONARSWEEP_TARGET_REPO: repoDir,
        SONARSWEEP_POLL_INTERVAL_MS: "15"
      });
      const config = {
        ...baseConfig,
        runsDir,
        reportsDir,
        storageDir: path.join(runsDir, "state")
      };

      let cycleAttempt = 0;
      const summary = await runNightShiftSession({
        config,
        pollIntervalMs: 15,
        maxCycles: 1,
        fetchIssues: async () => {
          cycleAttempt += 1;
          if (cycleAttempt === 1) {
            throw new Error("Model stream stalled: Model provider sent no first byte within 60 seconds");
          }
          return [];
        },
        runModel: async () => JSON.stringify({ summary: "No issues", rationales: {} })
      });

      assert.equal(cycleAttempt, 2);
      assert.equal(summary.cyclesExecuted, 1);
      assert.equal(summary.stoppedReason, "max_cycles");
      const logText = readFileSync(summary.logFilePath, "utf8");
      assert.ok(logText.includes("not counted as completed cycle; failedCycles=1"));
    } finally {
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });
});
