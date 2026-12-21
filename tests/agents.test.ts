import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSonarScout } from "../src/agents/sonar-scout.js";
import { runFixPlanner } from "../src/agents/fix-planner.js";
import { runTirionWorker } from "../src/agents/tirion-worker.js";
import type { FixPlan, PrioritizedIssue, SonarIssue } from "../src/types.js";

describe("Phase 3: SonarSweep Specialist Agents", () => {
  it("Agent 1 (Sonar Scout): categorizes, deduplicates, and prioritizes issues", async () => {
    const sampleIssues: SonarIssue[] = [
      {
        key: "SMELL-1",
        rule: "typescript:S1135",
        category: "CODE_SMELL",
        severity: "MINOR",
        message: "Complete the task associated with this TODO comment.",
        filePath: "src/utils/helper.ts",
        line: 12,
        status: "OPEN"
      },
      {
        key: "VULN-1",
        rule: "typescript:S2068",
        category: "VULNERABILITY",
        severity: "BLOCKER",
        message: "Hard-coded credential detected.",
        filePath: "src/auth.ts",
        line: 5,
        status: "OPEN"
      },
      {
        key: "VULN-DUP",
        rule: "typescript:S2068",
        category: "VULNERABILITY",
        severity: "BLOCKER",
        message: "Hard-coded credential detected.",
        filePath: "src/auth.ts",
        line: 5,
        status: "OPEN"
      },
      {
        key: "ALREADY-DONE",
        rule: "typescript:S1854",
        category: "BUG",
        severity: "MAJOR",
        message: "Dead store.",
        filePath: "src/index.ts",
        line: 20,
        status: "OPEN"
      }
    ];

    const report = await runSonarScout({
      model: "google:gemini-2.5-flash",
      sonarQubeUrl: "http://localhost:9000",
      processedIssueKeys: new Set(["ALREADY-DONE"]),
      fetchIssues: async () => sampleIssues,
      runModel: async () =>
        JSON.stringify({
          summary: "1 blocker vulnerability and 1 minor code smell.",
          rationales: {
            "VULN-1": "Critical security risk from hardcoded credential.",
            "SMELL-1": "Low-priority cleanup."
          }
        })
    });

    assert.equal(report.totalFetched, 4);
    assert.equal(report.countsByCategory.VULNERABILITY, 2);
    assert.equal(report.countsByCategory.BUG, 1);
    assert.equal(report.countsByCategory.CODE_SMELL, 1);
    assert.deepEqual(report.duplicateKeys, ["VULN-DUP", "ALREADY-DONE"]);
    assert.equal(report.prioritizedIssues.length, 2);
    assert.equal(report.prioritizedIssues[0].key, "VULN-1");
    assert.equal(report.prioritizedIssues[1].key, "SMELL-1");
  });

  it("Agent 2 (Fix Planner): creates safe plan, rejects .env, and flags high-risk for human approval", async () => {
    const tempRepo = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-planner-"));
    try {
      mkdirSync(path.join(tempRepo, "src"), { recursive: true });
      writeFileSync(path.join(tempRepo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b;\n");

      const safeIssue: PrioritizedIssue = {
        key: "BUG-10",
        rule: "typescript:S100",
        category: "BUG",
        severity: "MAJOR",
        message: "Missing null check",
        filePath: "src/math.ts",
        line: 1,
        status: "OPEN",
        priorityScore: 70,
        scoutRationale: "Major bug"
      };

      const safePlan = await runFixPlanner(safeIssue, {
        model: "google:gemini-2.5-flash",
        targetRepo: tempRepo,
        runModel: async () =>
          JSON.stringify({
            rootCause: "Input validation missing",
            summary: "Validate arguments in add()",
            riskLevel: "low",
            safeToAutomate: true,
            steps: ["Add finite number check in src/math.ts"],
            testCommand: "npm test"
          })
      });

      assert.equal(safePlan.approved, true);
      assert.equal(safePlan.requiresHumanApproval, false);
      assert.equal(safePlan.riskLevel, "low");

      const sensitiveIssue: PrioritizedIssue = {
        ...safeIssue,
        key: "SEC-1",
        filePath: ".env"
      };
      const rejectedPlan = await runFixPlanner(sensitiveIssue, {
        model: "google:gemini-2.5-flash",
        targetRepo: tempRepo
      });
      assert.equal(rejectedPlan.approved, false);
      assert.equal(rejectedPlan.requiresHumanApproval, true);

      const vulnIssue: PrioritizedIssue = {
        ...safeIssue,
        key: "VULN-99",
        category: "VULNERABILITY",
        severity: "CRITICAL"
      };
      const gatedPlan = await runFixPlanner(vulnIssue, {
        model: "google:gemini-2.5-flash",
        targetRepo: tempRepo,
        runModel: async () =>
          JSON.stringify({
            rootCause: "Auth bypass",
            summary: "Patch auth",
            riskLevel: "high",
            safeToAutomate: true,
            steps: ["Update auth guard"]
          })
      });
      assert.equal(gatedPlan.approved, false);
      assert.equal(gatedPlan.requiresHumanApproval, true);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it("Agent 3 (Tirion Worker): creates branch, invokes Tirion, runs tests, and never merges", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-worker-"));
    try {
      const gitCalls: string[][] = [];
      const mockGit = async (args: readonly string[]) => {
        gitCalls.push([...args]);
        if (args[0] === "rev-parse") return { stdout: "main", stderr: "" };
        if (args[0] === "status") return { stdout: "M src/math.ts", stderr: "" };
        if (args[0] === "diff") return { stdout: "src/math.ts | 2 +-", stderr: "" };
        return { stdout: "", stderr: "" };
      };

      const unapprovedPlan: FixPlan = {
        issueKey: "VULN-99",
        approved: false,
        requiresHumanApproval: true,
        riskLevel: "high",
        summary: "Patch auth",
        rootCause: "Auth issue",
        targetFiles: ["src/auth.ts"],
        steps: ["Update auth"]
      };

      const skipped = await runTirionWorker(unapprovedPlan, {
        targetRepo: tempDir,
        baseBranch: "main",
        tirionBin: "tirion",
        timeoutSeconds: 60,
        subagentSessionsFilePath: path.join(tempDir, "sessions.json"),
        gitRunner: mockGit
      });
      assert.equal(skipped.status, "skipped");
      assert.equal(gitCalls.length, 0);

      const approvedPlan: FixPlan = {
        issueKey: "BUG-42",
        approved: true,
        requiresHumanApproval: false,
        riskLevel: "low",
        summary: "Fix off-by-one",
        rootCause: "Loop bound error",
        targetFiles: ["src/math.ts"],
        steps: ["Change <= to <"],
        testCommand: "npm test"
      };

      const result = await runTirionWorker(approvedPlan, {
        targetRepo: tempDir,
        baseBranch: "main",
        tirionBin: "tirion",
        timeoutSeconds: 60,
        subagentSessionsFilePath: path.join(tempDir, "sessions.json"),
        gitRunner: mockGit,
        tirionExecutor: async (input) => {
          assert.ok(input.prompt.includes("BUG-42"));
          return {
            sessionId: "subagent-1",
            exitCode: 0,
            stdout: "Applied fix",
            stderr: "",
            status: "succeeded"
          };
        },
        testRunner: async () => ({ passed: true, output: "All tests passed" })
      });

      assert.equal(result.status, "fixed");
      assert.equal(result.testsPassed, true);
      assert.equal(result.branchName, "sonarsweep/bug-42");
      assert.equal(
        gitCalls.some((c) => c[0] === "merge" || c[0] === "push"),
        false
      );
      assert.equal(
        gitCalls.some((c) => c[0] === "checkout" && c[1] === "-b" && c[2] === "sonarsweep/bug-42"),
        true
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
