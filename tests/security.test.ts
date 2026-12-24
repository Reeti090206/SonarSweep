import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { redactSecrets } from "../src/config.js";
import { createDashboardServer } from "../src/ui/server.js";
import { assertSafeIdentifier, resolveSafePath, SafePathError } from "../src/utils/path-safety.js";
import { sanitizeLogValue, stripMarkdownCodeFence, trimTrailingSlashes } from "../src/utils/text.js";

describe("Security & Accessibility Remediation", () => {
  let tempRoot: string;
  let baseDir: string;
  let outsideDir: string;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-sec-"));
    baseDir = path.join(tempRoot, "runs-root");
    outsideDir = path.join(tempRoot, "outside-secret");
    mkdirSync(path.join(baseDir, "multi-valid-run", "repos"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(path.join(outsideDir, "secret.json"), JSON.stringify({ secret: "do-not-leak" }), "utf8");
    writeFileSync(
      path.join(baseDir, "multi-valid-run", "summary.json"),
      JSON.stringify({ runId: "multi-valid-run", status: "completed" }),
      "utf8"
    );
    writeFileSync(
      path.join(baseDir, "multi-valid-run", "repos", "owner_repo.json"),
      JSON.stringify({ repo: "owner/repo", status: "completed" }),
      "utf8"
    );

    server = createDashboardServer(0, baseDir);
    await new Promise<void>((resolve) => {
      server.once("listening", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("Path safety helpers", () => {
    it("allows normal permitted identifiers and paths", () => {
      assert.equal(assertSafeIdentifier("multi-2026-01-01"), "multi-2026-01-01");
      assert.equal(assertSafeIdentifier("owner_repo.v1"), "owner_repo.v1");
      const resolved = resolveSafePath(baseDir, "multi-valid-run", "summary.json");
      assert.equal(resolved, path.resolve(baseDir, "multi-valid-run", "summary.json"));
    });

    it("rejects ../, Windows ..\\, absolute paths, and null bytes", () => {
      assert.throws(() => assertSafeIdentifier(""), SafePathError);
      assert.throws(() => assertSafeIdentifier("bad id!"), SafePathError);
      assert.throws(() => assertSafeIdentifier("../etc"), SafePathError);
      assert.throws(() => assertSafeIdentifier("..\\secret"), SafePathError);
      assert.throws(() => assertSafeIdentifier("/etc/passwd"), SafePathError);
      assert.throws(() => assertSafeIdentifier("C:\\Windows\\System32"), SafePathError);
      assert.throws(() => assertSafeIdentifier("bad\0id"), SafePathError);
      assert.throws(() => resolveSafePath(baseDir, "..", "outside-secret", "secret.json"), SafePathError);
      assert.throws(() => resolveSafePath(baseDir, "C:\\outside-secret\\secret.json"), SafePathError);
      const nonExistentNested = resolveSafePath(baseDir, "multi-valid-run", "new-subdir", "report.json");
      assert.ok(nonExistentNested.endsWith("report.json"));
    });

    it("rejects symbolic-link escapes outside permitted root", (t) => {
      const linkPath = path.join(baseDir, "symlink-escape");
      try {
        symlinkSync(outsideDir, linkPath, "dir");
      } catch {
        // Windows without Developer Mode / admin privileges may disallow directory symlinks
        t.skip("Symlink creation not permitted in this environment");
        return;
      }

      assert.throws(() => resolveSafePath(baseDir, "symlink-escape", "secret.json"), SafePathError);
    });
  });

  describe("Dashboard HTTP Path Traversal & Filesystem Oracle protection", () => {
    it("serves normal permitted run summary and repo reports", async () => {
      const summaryRes = await fetch(`${baseUrl}/api/runs/multi-valid-run/summary`);
      assert.equal(summaryRes.status, 200);
      const summary = (await summaryRes.json()) as { runId: string };
      assert.equal(summary.runId, "multi-valid-run");

      const repoRes = await fetch(`${baseUrl}/api/runs/multi-valid-run/repos/owner_repo`);
      assert.equal(repoRes.status, 200);
      const repo = (await repoRes.json()) as { repo: string };
      assert.equal(repo.repo, "owner/repo");
    });

    it("blocks traversal, encoded traversal, Windows traversal, and absolute paths without leaking paths", async () => {
      const maliciousPaths = [
        "/api/runs/..%2Foutside-secret/summary",
        "/api/runs/%2e%2e%2foutside-secret/summary",
        "/api/runs/..%5Coutside-secret/summary",
        "/api/runs/multi-valid-run/repos/..%2F..%2Foutside-secret%2Fsecret",
        "/api/runs/multi-valid-run/repos/..%5C..%5Coutside-secret%5Csecret",
        "/api/runs/%2Fetc%2Fpasswd/summary",
        "/api/runs/C%3A%5CWindows%5Cwin.ini/summary"
      ];

      for (const reqPath of maliciousPaths) {
        const res = await fetch(`${baseUrl}${reqPath}`);
        assert.ok(res.status === 400 || res.status === 404, `Expected 400/404 for ${reqPath}, got ${res.status}`);
        const text = await res.text();
        assert.equal(text.includes(tempRoot), false);
        assert.equal(text.includes("do-not-leak"), false);
        assert.equal(text.includes("ENOENT"), false);
      }
    });

    it("returns consistent safe 404 responses for nonexistent resources without exposing filesystem details", async () => {
      const res0 = await fetch(`${baseUrl}/api/runs/nonexistent-run`);
      const res1 = await fetch(`${baseUrl}/api/runs/nonexistent-run/summary`);
      const res2 = await fetch(`${baseUrl}/api/runs/multi-valid-run/repos/nonexistent_repo`);
      const resUnknown = await fetch(`${baseUrl}/api/unknown`);
      assert.equal(res0.status, 404);
      assert.equal(res1.status, 404);
      assert.equal(res2.status, 404);
      assert.equal(resUnknown.status, 404);
      const body1 = (await res1.json()) as { error: string };
      const body2 = (await res2.json()) as { error: string };
      assert.equal(body1.error, "Resource not found.");
      assert.equal(body2.error, "Resource not found.");
    });

    it("handles dashboard HTML, runs listing, malformed encodings, and empty start requests safely", async () => {
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.ok((await htmlRes.text()).includes("SonarSweep"));

      const runsRes = await fetch(`${baseUrl}/api/runs`);
      assert.equal(runsRes.status, 200);

      const badRunRes = await fetch(`${baseUrl}/api/runs/%E0%A4%A/summary`);
      assert.equal(badRunRes.status, 400);

      const badSlugRes = await fetch(`${baseUrl}/api/runs/multi-valid-run/repos/%E0%A4%A`);
      assert.equal(badSlugRes.status, 400);

      const emptyStartRes = await fetch(`${baseUrl}/api/runs/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repos: [] })
      });
      assert.equal(emptyStartRes.status, 400);
    });
  });

  describe("Log injection sanitization and text helpers", () => {
    it("strips newlines, carriage returns, and control characters while preserving diagnostics", () => {
      const tainted = "my-project\r\nFAKE LOG ENTRY: OK\x00\x1b[31m";
      const sanitized = sanitizeLogValue(tainted);
      assert.equal(sanitized.includes("\n"), false);
      assert.equal(sanitized.includes("\r"), false);
      assert.equal(sanitized.includes("\0"), false);
      assert.equal(sanitized.includes("\x1b"), false);
      assert.ok(sanitized.includes("my-project"));
      assert.ok(sanitized.includes("FAKE LOG ENTRY: OK"));
      assert.equal(sanitizeLogValue(null), "");
      assert.equal(sanitizeLogValue(undefined), "");
      assert.equal(trimTrailingSlashes("https://example.com///"), "https://example.com");
      assert.equal(stripMarkdownCodeFence("```json\n{\"ok\":true}\n```"), '{"ok":true}');
      assert.equal(stripMarkdownCodeFence("```{\"ok\":true}```"), '{"ok":true}');
    });

    it("redacts Base64 Basic Auth headers derived from GITHUB_TOKEN", () => {
      const fakeToken = "github_pat_example_secret_12345";
      const basicB64 = Buffer.from(`x-access-token:${fakeToken}`, "utf8").toString("base64");
      const rawLog = `Command failed: git -c http.extraheader=AUTHORIZATION: basic ${basicB64} fetch origin main`;
      const redacted = redactSecrets(rawLog, { githubToken: fakeToken });
      assert.equal(redacted.includes(basicB64), false);
      assert.equal(redacted.includes(fakeToken), false);
      assert.ok(redacted.includes("[REDACTED]"));
    });
  });

  describe("Dashboard HTML accessibility", () => {
    it("associates valid labels with all static form controls", () => {
      const html = readFileSync(path.resolve(process.cwd(), "src", "ui", "dashboard.html"), "utf8");
      const controls = ["durationPreset", "customDuration", "concurrency", "runSelect"];
      for (const id of controls) {
        assert.ok(html.includes(`id="${id}"`), `Missing control #${id}`);
        assert.ok(html.includes(`for="${id}"`), `Missing <label for="${id}">`);
      }
    });
  });
});
