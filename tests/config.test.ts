import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, redactSecrets } from "../src/config.js";

describe("SonarSweep configuration", () => {
  it("loads safe defaults including a 6-hour (360-minute) session window", () => {
    const config = loadConfig({});
    assert.equal(config.model, "google:gemini-2.5-flash");
    assert.equal(config.runDurationMinutes, 360);
    assert.equal(config.sessionDurationMs, 6 * 60 * 60 * 1000);
    assert.equal(config.maxIssuesPerCycle, 5);
    assert.equal(config.tirionBin, "tirion");
    assert.equal(config.baseBranch, "main");
  });

  it("supports RUN_DURATION_MINUTES=30 and rejects invalid values", () => {
    const thirtyMin = loadConfig({ RUN_DURATION_MINUTES: "30" });
    assert.equal(thirtyMin.runDurationMinutes, 30);
    assert.equal(thirtyMin.sessionDurationMs, 30 * 60 * 1000);

    assert.throws(
      () => loadConfig({ RUN_DURATION_MINUTES: "0" }),
      /RUN_DURATION_MINUTES must be a positive integer/
    );
  });

  it("rejects invalid numeric values", () => {
    assert.throws(
      () => loadConfig({ SONARSWEEP_SESSION_MS: "-10" }),
      /SONARSWEEP_SESSION_MS must be a positive integer/
    );
  });

  it("redacts API keys and tokens from log text", () => {
    const config = loadConfig({
      GEMINI_API_KEY: "secret-gemini-1234",
      SONARQUBE_TOKEN: "squ_secret_5678"
    });
    const raw = "Failed using secret-gemini-1234 and squ_secret_5678";
    const safe = redactSecrets(raw, config);

    assert.equal(safe.includes("secret-gemini-1234"), false);
    assert.equal(safe.includes("squ_secret_5678"), false);
    assert.equal(safe, "Failed using [REDACTED] and [REDACTED]");
  });
});
