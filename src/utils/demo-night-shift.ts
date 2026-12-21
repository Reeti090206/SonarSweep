import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, loadDotEnv } from "../config.js";
import { runNightShift } from "../orchestrator/night-shift.js";
import type { SonarIssue } from "../types.js";

/**
 * Live demonstration of the SonarSweep Omega workflow on a temporary Git repository.
 * Uses real Gemini calls for Sonar Scout and Fix Planner (requires GEMINI_API_KEY in .env).
 */
async function main(): Promise<void> {
  loadDotEnv();
  const baseConfig = loadConfig();

  if (!baseConfig.geminiApiKey) {
    console.error("Cannot run live demo: GEMINI_API_KEY is not set in .env or environment.");
    console.error("Copy .env.example to .env, add your GEMINI_API_KEY, and run `npm run demo` again.");
    process.exitCode = 1;
    return;
  }

  const demoRoot = mkdtempSync(path.join(os.tmpdir(), "sonarsweep-demo-"));
  const repoDir = path.join(demoRoot, "sample-repo");

  try {
    mkdirSync(path.join(repoDir, "src"), { recursive: true });
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "sample-repo", version: "1.0.0", scripts: { test: "node -e \"console.log('ok')\"" } }, null, 2)
    );
    writeFileSync(
      path.join(repoDir, "src", "divide.ts"),
      "export function divide(a: number, b: number): number {\n  return a / b;\n}\n"
    );

    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "demo@sonarsweep.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "SonarSweep Demo"], { cwd: repoDir });
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "Initial sample repo"], { cwd: repoDir });

    const sampleIssues: SonarIssue[] = [
      {
        key: "DEMO-BUG-1",
        rule: "typescript:S2259",
        category: "BUG",
        severity: "MAJOR",
        message: "Guard against division by zero when b is 0.",
        filePath: "src/divide.ts",
        line: 2,
        status: "OPEN"
      }
    ];

    const summary = await runNightShift({
      config: {
        ...baseConfig,
        targetRepo: repoDir,
        baseBranch: "main",
        runsDir: path.join(demoRoot, "runs"),
        reportsDir: path.join(demoRoot, "reports"),
        storageDir: path.join(demoRoot, "runs", "state")
      },
      fetchIssues: async () => sampleIssues
    });

    console.log("\nLive Demo Summary:");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    rmSync(demoRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("Demo failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
