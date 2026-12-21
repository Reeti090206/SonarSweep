import { runAgent } from "@future-agi/omega-sdk";
import { loadConfig, loadDotEnv, redactSecrets } from "../config.js";

/**
 * Small connectivity test that calls Google Gemini through Future AGI Omega.
 * Reads GEMINI_API_KEY and OMEGA_MODEL from .env / environment variables.
 */
export async function runGeminiConnectivityCheck(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();

  console.log(`Testing Omega + Gemini connectivity using model: ${config.model}`);
  console.log(`GEMINI_API_KEY present: ${Boolean(config.geminiApiKey)}`);

  const testAgent = {
    name: "SonarSweep Connectivity Probe",
    instructions: "You are a connectivity check. Reply with a short confirmation.",
    model: config.model
  };

  try {
    const result = await runAgent(
      testAgent,
      "Reply with exactly: SONARSWEEP_GEMINI_OK"
    );
    console.log("Gemini API response received:");
    console.log(result.content);
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    console.error("Gemini connectivity check failed:");
    console.error(redactSecrets(rawMessage, config));
    process.exitCode = 1;
  }
}

runGeminiConnectivityCheck().catch((error) => {
  console.error("Gemini connectivity check failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
