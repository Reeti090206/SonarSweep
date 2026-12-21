import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { runNightShift } from "../src/orchestrator/night-shift.js";
import type { SonarIssue } from "../src/types.js";

describe("Phase 4: Omega Night Shift Orchestrator", () => {
  it("coordinates Scout -> Planner -> Tirion Worker, checkpoints, avoids duplicates, and generates Morning Report", async () => {
    const tempWorkspace = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-orch-"));
    const repoDir = path.join(tempWorkspace, "repo");
    const runsDir = path.join(tempWorkspace, "runs");
    const reportsDir = path.join(tempWorkspace, "reports");

    try {
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      writeFileSync(path.join(repoDir, "src", "calc.ts"), "export function sum(a: number, b: number) { return a + b; }\n");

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
          severity: "MAJOR",
          message: "Validate inputs",
          filePath: "src/calc.ts",
          line: 1,
          status: "OPEN"
        },
        {
          key: "VULN-2",
          rule: "typescript:S2068",
          category: "VULNERABILITY",
          severity: "BLOCKER",
          message: "High-risk auth issue",
          filePath: "src/calc.ts",
          line: 1,
          status: "OPEN"
        }
      ];

      let modelCallCount = 0;
      const summary = await runNightShift({
        config,
        fetchIssues: async () => issues,
        runModel: async (agentDef) => {
          modelCallCount += 1;
          if (agentDef.spec.name === "Sonar Scout") {
            return JSON.stringify({
              summary: "2 issues triaged",
              rationales: { "BUG-1": "Fixable bug", "VULN-2": "High-risk vulnerability" }
            });
          }
          return JSON.stringify({
            rootCause: "Example root cause",
            summary: "Example fix",
            riskLevel: "low",
            safeToAutomate: true,
            steps: ["Update src/calc.ts"],
            testCommand: "npm test"
          });
        },
        gitRunner: async (args) => {
          if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
          if (args[0] === "status") return { stdout: "M src/calc.ts", stderr: "" };
          if (args[0] === "diff") return { stdout: "src/calc.ts | 1 +", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        tirionExecutor: async () => ({
          sessionId: "subagent-test-1",
          exitCode: 0,
          stdout: "Fixed",
          stderr: "",
          status: "succeeded"
        }),
        testRunner: async () => ({ passed: true, output: "ok" })
      });

      assert.equal(summary.outcomes.length, 2);
      assert.equal(summary.outcomes.find((o) => o.issueKey === "VULN-2")?.status, "rejected");
      assert.equal(summary.outcomes.find((o) => o.issueKey === "BUG-1")?.status, "fixed");
      assert.ok(modelCallCount >= 3);
      assert.equal(existsSync(summary.reportPath), true);
      assert.equal(existsSync(summary.logFilePath), true);
      assert.equal(existsSync(path.join(config.storageDir, "workflow-runs.json")), true);

      const reportText = readFileSync(summary.reportPath, "utf8");
      assert.ok(reportText.includes("BUG-1"));
      assert.ok(reportText.includes("VULN-2"));

      // Second run should skip already-processed issues (no duplicate execution)
      const secondRun = await runNightShift({
        config,
        fetchIssues: async () => issues,
        runModel: async () => {
          throw new Error("Should not call model when all issues were already processed.");
        }
      });
      assert.equal(secondRun.outcomes.length, 0);
    } finally {
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });
});
