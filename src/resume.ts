import { loadConfig, loadDotEnv, validateStartupCredentials } from "./config.js";
import { resumeNightShift } from "./orchestrator/night-shift.js";
import { NightShiftStateStore } from "./storage/state-store.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  validateStartupCredentials(config);
  const store = new NightShiftStateStore(config.storageDir);
  const existing = store.loadState();

  if (!existing) {
    console.log("No previous Night Shift session found to resume. Starting a fresh session...");
  } else {
    console.log(`Resuming Night Shift session: ${existing.sessionId}`);
    console.log(`Stage: ${existing.currentStage}`);
    console.log(`Completed tasks: ${existing.completedTaskIds.length}`);
    console.log(`Pending tasks: ${existing.pendingTaskIds.length}`);
  }

  const summary = await resumeNightShift({ config });

  console.log("\nResume complete.");
  console.log(`Session ID: ${summary.sessionId}`);
  console.log(`Resumed from checkpoint: ${summary.resumed}`);
  console.log(`Tasks processed this run: ${summary.outcomes.length}`);
  console.log(`Morning report: ${summary.reportPath}`);
}

main().catch((error) => {
  console.error("SonarSweep resume failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
