import { loadConfig, loadDotEnv, validateStartupCredentials } from "./config.js";
import { runNightShift } from "./orchestrator/night-shift.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  validateStartupCredentials(config);

  console.log("Starting SonarSweep – Autonomous Tech Debt Night Crew...");
  const summary = await runNightShift({ config });

  console.log("\nNight Shift complete.");
  console.log(`Session ID: ${summary.sessionId}`);
  console.log(`Tasks processed: ${summary.outcomes.length}`);
  console.log(`Stopped reason: ${summary.stoppedReason}`);
  console.log(`Morning report: ${summary.reportPath}`);
  console.log(`Execution log: ${summary.logFilePath}`);
}

main().catch((error) => {
  console.error("SonarSweep Night Shift failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
