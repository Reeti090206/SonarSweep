
import { runAgent } from "@future-agi/omega-core";

const MODEL = "google:gemini-3.5-flash-lite";

const sonarScout = {
  name: "Sonar Scout",
  instructions: `
    You are Sonar Scout, an intelligent software quality analyst.

    Your responsibilities:
    1. Understand software quality problems.
    2. Identify possible bugs and code smells.
    3. Explain why an issue matters.
    4. Suggest safe improvements.
    5. Never claim that you inspected real code unless it was provided.

    Always give clear, beginner-friendly explanations.
  `,
  model: MODEL
};

async function main() {
  console.log("Starting Sonar Scout...");

  const result = await runAgent(
    sonarScout,
    "Introduce yourself and explain how you will help the SonarSweep project."
  );

  console.log("\nSonar Scout response:\n");
  console.log(result.content);
}

main().catch((error) => {
  console.error("Sonar Scout failed:", error);
  process.exitCode = 1;
});
