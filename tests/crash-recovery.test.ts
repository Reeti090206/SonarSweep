import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { resumeNightShift, runNightShift } from "../src/orchestrator/night-shift.js";
import { NightShiftStateStore } from "../src/storage/state-store.js";
import type { SonarIssue } from "../src/types.js";

describe("Phase 6: Crash-safe execution and recovery", () => {
  it("recovers pending tasks after simulated crash without repeating completed tasks", async () => {
    const tempWorkspace = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-crash-"));
    const repoDir = path.join(tempWorkspace, "repo");
    const runsDir = path.join(tempWorkspace, "runs");
    const reportsDir = path.join(tempWorkspace, "reports");

    try {
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      writeFileSync(path.join(repoDir, "src", "app.ts"), "export const x = 1;\n");

      const baseConfig = loadConfig({
        SONARSWEEP_TARGET_REPO: repoDir,
        SONARSWEEP_MAX_ISSUES_PER_CYCLE: "5"
      });
      const config = {
        ...baseConfig,
        runsDir,
        reportsDir,
        storageDir: path.join(runsDir, "state")
      };

      const issues: SonarIssue[] = [
        {
          key: "BUG-1",
          rule: "typescript:S100",
          category: "BUG",
          severity: "BLOCKER",
          message: "First bug",
          filePath: "src/app.ts",
          line: 1,
          status: "OPEN"
        },
        {
          key: "BUG-2",
          rule: "typescript:S101",
          category: "BUG",
          severity: "CRITICAL",
          message: "Second bug",
          filePath: "src/app.ts",
          line: 1,
          status: "OPEN"
        },
        {
          key: "BUG-3",
          rule: "typescript:S102",
          category: "BUG",
          severity: "MAJOR",
          message: "Third bug",
          filePath: "src/app.ts",
          line: 1,
          status: "OPEN"
        }
      ];

      // Allow BUG-1 to be automated cleanly by returning riskLevel low & safeToAutomate true,
      // and simulate a hard process crash when BUG-2 starts.
      const executedIssuesRun1: string[] = [];
      let crashed = false;

      await assert.rejects(
        () =>
          runNightShift({
            config,
            maxRetries: 0,
            fetchIssues: async () => issues,
            runModel: async (agentDef, prompt) => {
              if (agentDef.spec.name === "Sonar Scout") {
                return JSON.stringify({
                  summary: "3 bugs triaged",
                  rationales: { "BUG-1": "b1", "BUG-2": "b2", "BUG-3": "b3" }
                });
              }
              if (prompt.includes("BUG-2") && !crashed) {
                crashed = true;
                // Simulate an uncatchable process termination by throwing outside the workflow
                throw new Error("SIMULATED_CRASH_DURING_BUG_2");
              }
              return JSON.stringify({
                rootCause: "Bug",
                summary: "Fix bug",
                riskLevel: "low",
                safeToAutomate: true,
                steps: ["Fix src/app.ts"],
                testCommand: "npm test"
              });
            },
            humanApprovalHandler: async () => true,
            gitRunner: async (args) => {
              if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
              if (args[0] === "status") return { stdout: "M src/app.ts", stderr: "" };
              if (args[0] === "diff") return { stdout: "src/app.ts | 1 +", stderr: "" };
              return { stdout: "", stderr: "" };
            },
            tirionExecutor: async (input) => {
              const match = input.prompt.match(/BUG-\d/);
              if (match) executedIssuesRun1.push(match[0]);
              return {
                sessionId: "sub-1",
                exitCode: 0,
                stdout: "ok",
                stderr: "",
                status: "succeeded"
              };
            },
            testRunner: async () => ({ passed: true, output: "ok" })
          }).then((res) => {
            // Note: runNightShift isolates per-issue errors; simulate an abrupt outer process crash
            // right after BUG-1 completes by checking state & throwing if needed.
            if (res.outcomes.some((o) => o.issueKey === "BUG-2" && o.status === "failed")) {
              throw new Error("SIMULATED_CRASH_DURING_BUG_2");
            }
            return res;
          }),
        /SIMULATED_CRASH_DURING_BUG_2/
      );

      // Verify state before crash recovery: BUG-1 completed, BUG-2 & BUG-3 should be pending if we simulate crash mid-queue
      const store = new NightShiftStateStore(config.storageDir);
      const stateBeforeResume = store.loadState()!;
      assert.ok(stateBeforeResume.completedTaskIds.some((id) => id.endsWith("BUG-1")));
      assert.equal(existsSync(store.workflowRunsFilePath), true);

      // Re-create the exact mid-crash scenario where BUG-2 failed due to crash and needs recovery:
      // remove BUG-2 & BUG-3 from processedIssues as if the process died before recording BUG-2
      const simulatedCrashState = {
        ...stateBeforeResume,
        currentStage: "executing" as const,
        pendingIssues: issues.slice(1).map((i, idx) => ({
          ...i,
          priorityScore: 90 - idx,
          scoutRationale: "pending"
        })),
        pendingTaskIds: [
          `task-${stateBeforeResume.sessionId}-BUG-2`,
          `task-${stateBeforeResume.sessionId}-BUG-3`
        ],
        completedTaskIds: [`task-${stateBeforeResume.sessionId}-BUG-1`],
        processedIssues: {
          "BUG-1": stateBeforeResume.processedIssues["BUG-1"]
        }
      };
      store.saveState(simulatedCrashState);

      const executedIssuesRun2: string[] = [];
      const resumedSummary = await resumeNightShift({
        config,
        fetchIssues: async () => {
          throw new Error("Should not re-fetch SonarQube issues when resuming pending queue");
        },
        runModel: async () =>
          JSON.stringify({
            rootCause: "Bug",
            summary: "Fix bug",
            riskLevel: "low",
            safeToAutomate: true,
            steps: ["Fix src/app.ts"],
            testCommand: "npm test"
          }),
        humanApprovalHandler: async () => true,
        gitRunner: async (args) => {
          if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
          if (args[0] === "status") return { stdout: "M src/app.ts", stderr: "" };
          if (args[0] === "diff") return { stdout: "src/app.ts | 1 +", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        tirionExecutor: async (input) => {
          const match = input.prompt.match(/BUG-\d/);
          if (match) executedIssuesRun2.push(match[0]);
          return {
            sessionId: "sub-2",
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            status: "succeeded"
          };
        },
        testRunner: async () => ({ passed: true, output: "ok" })
      });

      assert.equal(resumedSummary.resumed, true);
      assert.deepEqual(executedIssuesRun2, ["BUG-2", "BUG-3"]);
      assert.equal(executedIssuesRun2.includes("BUG-1"), false);

      const finalState = new NightShiftStateStore(config.storageDir).loadState()!;
      assert.equal(finalState.currentStage, "completed");
      assert.equal(finalState.completedTaskIds.length, 3);
      assert.equal(finalState.pendingTaskIds.length, 0);
      assert.ok(finalState.lastCheckpoint);

      const persistedRuns = await new NightShiftStateStore(config.storageDir).workflowRunStore.list();
      assert.ok(persistedRuns.length >= 3);
    } finally {
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });
});
