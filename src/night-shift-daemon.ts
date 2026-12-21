import { loadConfig, loadDotEnv } from "./config.js";
import { runNightShiftSession } from "./orchestrator/night-shift.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const controller = new AbortController();

  const handleSignal = (signalName: string) => {
    console.log(`\nReceived ${signalName}. Finishing current step and shutting down gracefully...`);
    controller.abort();
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  console.log("Starting SonarSweep 6-Hour Autonomous Night Shift...");
  console.log(`Session duration: ${(config.sessionDurationMs / 3_600_000).toFixed(2)}h | Poll interval: ${(config.pollIntervalMs / 1000).toFixed(0)}s`);
  console.log("Press Ctrl+C or run `npm run stop` in another terminal for graceful shutdown.");

  const summary = await runNightShiftSession({
    config,
    signal: controller.signal
  });

  console.log("\nNight Shift Session Ended.");
  console.log(`Session ID: ${summary.sessionId}`);
  console.log(`Cycles executed: ${summary.cyclesExecuted}`);
  console.log(`Issues processed: ${summary.totalOutcomes.length}`);
  console.log(`Stopped reason: ${summary.stoppedReason}`);
  console.log(`Morning report: ${summary.reportPath}`);
}

main().catch((error) => {
  console.error("Night Shift daemon failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
