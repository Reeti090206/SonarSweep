import { loadConfig, loadDotEnv, validateStartupCredentials } from "./config.js";
import { runNightShiftSession } from "./orchestrator/night-shift.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--competition")) {
    process.env.COMPETITION_MODE = "true";
  }
  const durIdx = argv.indexOf("--duration");
  if (durIdx !== -1 && argv[durIdx + 1]) {
    process.env.RUN_DURATION_MINUTES = argv[durIdx + 1];
  }

  loadDotEnv();
  const config = loadConfig();
  validateStartupCredentials(config);
  const controller = new AbortController();

  const handleSignal = (signalName: string) => {
    console.log(`\nReceived ${signalName}. Finishing current step and shutting down gracefully...`);
    controller.abort();
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  console.log("Starting SonarSweep Autonomous Night Shift...");
  console.log(
    `Mode: ${config.competitionMode ? "COMPETITION (unlimited, no 6h auto-stop)" : `TESTING (${config.runDurationMinutes} minute(s))`} | Poll interval: ${(config.pollIntervalMs / 1000).toFixed(0)}s | Shutdown timeout: ${(config.shutdownTimeoutMs / 1000).toFixed(0)}s`
  );
  console.log("Press Ctrl+C or run `npm run stop` in another terminal for graceful shutdown.");

  const summary = await runNightShiftSession({
    config,
    signal: controller.signal
  });

  console.log("\nNight Shift Session Ended.");
  console.log(`Session ID: ${summary.sessionId}`);
  console.log(`Execution mode: ${summary.executionMode}`);
  console.log(`Configured duration: ${summary.configuredDurationMinutes ?? "unlimited"} minute(s)`);
  console.log(`Elapsed: ${(summary.elapsedMs / 1000).toFixed(2)}s (6h reached: ${summary.reachedSixHours})`);
  console.log(`Started: ${summary.startedAt}`);
  console.log(`Ended: ${summary.endedAt}`);
  console.log(`Cycles executed: ${summary.cyclesExecuted}`);
  console.log(`Issues processed: ${summary.totalOutcomes.length}`);
  console.log(`Stopped reason: ${summary.stoppedReason}`);
  console.log(`Morning report: ${summary.reportPath}`);
}

main().catch((error) => {
  console.error("Night Shift daemon failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
