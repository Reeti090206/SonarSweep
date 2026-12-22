import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, redactSecrets, validateStartupCredentials } from "../src/config.js";

describe("SonarSweep configuration", () => {
  it("loads safe defaults including a 6-hour (360-minute) session window and 180s first-byte timeout", () => {
    const config = loadConfig({});
    assert.equal(config.model, "google:gemini-3.5-flash-lite");
    assert.equal(config.fallbackModel, "google:gemini-3.5-flash-lite");
    assert.equal(config.firstByteTimeoutMs, 180_000);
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

    const compFlag = loadConfig({ COMPETITION_MODE: "true" });
    assert.equal(compFlag.competitionMode, true);
    assert.equal(compFlag.runDurationMinutes, null);
    assert.equal(compFlag.sessionDurationMs, null);

    const compUnlimited = loadConfig({ RUN_DURATION_MINUTES: "unlimited" });
    assert.equal(compUnlimited.competitionMode, true);
    assert.equal(compUnlimited.runDurationMinutes, null);
    assert.equal(compUnlimited.sessionDurationMs, null);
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

  it("validates required startup credentials and rejects missing or placeholder values", () => {
    const missingConfig = loadConfig({});
    assert.throws(
      () => validateStartupCredentials(missingConfig),
      /GEMINI_API_KEY.*SONARQUBE_TOKEN.*SONARQUBE_PROJECT_KEY/s
    );

    const placeholderConfig = loadConfig({
      GEMINI_API_KEY: "your_gemini_api_key_here",
      SONARQUBE_TOKEN: "your_sonarqube_user_token_here",
      SONARQUBE_PROJECT_KEY: "your_project_key_here"
    });
    assert.throws(() => validateStartupCredentials(placeholderConfig), /Missing required credentials/);

    const separateDevConfig = loadConfig({
      GEMINI_API_KEY: "test-dev-gemini-key-abc",
      SONARQUBE_TOKEN: "test-dev-sonar-token-xyz",
      SONARQUBE_PROJECT_KEY: "otherdev_sample-app",
      GITHUB_TOKEN: "ghp_test_dev_token_123"
    });
    assert.doesNotThrow(() => validateStartupCredentials(separateDevConfig, { requireGitHub: true }));
  });
});
