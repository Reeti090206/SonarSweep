import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NightShiftStateStore } from "../src/storage/state-store.js";
import { RunLogger } from "../src/storage/run-logger.js";

describe("Phase 2: Persistent storage and timestamped logging", () => {
  it("persists session state, prevents duplicate issues, and creates Omega stores", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-state-"));
    try {
      const store = new NightShiftStateStore(tempDir);
      const session = store.loadOrCreateSession(60_000, new Date("2026-12-21T21:00:00.000Z"));

      assert.ok(session.sessionId.startsWith("nightshift-"));
      assert.equal(store.hasProcessedIssue("ISSUE-1"), false);

      store.setActiveWorkflowRunId("wf-run-123");
      assert.equal(store.loadState()?.activeWorkflowRunId, "wf-run-123");

      store.recordIssueOutcome({
        issueKey: "ISSUE-1",
        category: "BUG",
        severity: "CRITICAL",
        filePath: "src/app.ts",
        status: "fixed",
        branchName: "sonarsweep/issue-1",
        testsPassed: true,
        reason: "Fixed null dereference",
        processedAt: "2026-12-21T21:05:00.000Z"
      });

      assert.equal(store.hasProcessedIssue("ISSUE-1"), true);
      assert.equal(store.loadState()?.activeWorkflowRunId, undefined);
      assert.ok(store.workflowRunStore);
      assert.ok(store.subagentSessionStore);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("writes timestamped JSONL logs with secrets redacted", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-logs-"));
    try {
      const logger = new RunLogger(tempDir, "session-test-1", {
        geminiApiKey: "gem-secret-9999",
        sonarQubeToken: "sq-secret-8888"
      });

      logger.info("scout", "Connecting with gem-secret-9999", { token: "sq-secret-8888" });

      const content = readFileSync(logger.logFilePath, "utf8").trim();
      const parsed = JSON.parse(content) as { message: string; data: { token: string }; timestamp: string };

      assert.ok(parsed.timestamp);
      assert.equal(parsed.message.includes("gem-secret-9999"), false);
      assert.equal(parsed.data.token, "[REDACTED]");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
