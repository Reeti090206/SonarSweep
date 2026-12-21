import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchSonarQubeIssues } from "../src/integrations/sonarqube.js";
import { createPullRequest, getRepositoryInfo, pushFeatureBranch } from "../src/integrations/github.js";

describe("Phase 5: External Integrations (SonarQube Cloud & GitHub)", () => {
  it("SonarQube: fetches issues with severity & status and handles 401 without leaking token", async () => {
    const issues = await fetchSonarQubeIssues(
      {
        baseUrl: "https://sonarcloud.io",
        token: "sq-fake-token",
        projectKey: "my-org_sonarsweep",
        organization: "my-org"
      },
      async (url, init) => {
        const parsed = new URL(String(url));
        assert.equal(parsed.pathname, "/api/issues/search");
        assert.equal(parsed.searchParams.get("componentKeys"), "my-org_sonarsweep");
        assert.equal(parsed.searchParams.get("organization"), "my-org");
        assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer sq-fake-token");

        return new Response(
          JSON.stringify({
            issues: [
              {
                key: "AY-123",
                rule: "typescript:S1854",
                type: "BUG",
                severity: "CRITICAL",
                message: "Remove useless assignment",
                component: "my-org_sonarsweep:src/index.ts",
                line: 10,
                status: "OPEN"
              }
            ]
          }),
          { status: 200 }
        );
      }
    );

    assert.equal(issues.length, 1);
    assert.equal(issues[0].severity, "CRITICAL");
    assert.equal(issues[0].status, "OPEN");
    assert.equal(issues[0].filePath, "src/index.ts");

    await assert.rejects(
      () =>
        fetchSonarQubeIssues(
          {
            baseUrl: "https://sonarcloud.io",
            token: "secret-sq-token-xyz",
            projectKey: "my-org_sonarsweep"
          },
          async () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" })
        ),
      (err: Error) => {
        assert.ok(err.message.includes("authentication failed"));
        assert.equal(err.message.includes("secret-sq-token-xyz"), false);
        return true;
      }
    );
  });

  it("GitHub: reads repo info, blocks pushing main, and opens PR for human review", async () => {
    const repo = await getRepositoryInfo(
      { token: "ghp_fake_token", owner: "Reeti090206", repo: "SonarSweep" },
      async (url) => {
        assert.equal(String(url), "https://api.github.com/repos/Reeti090206/SonarSweep");
        return new Response(
          JSON.stringify({
            full_name: "Reeti090206/SonarSweep",
            default_branch: "main",
            private: false,
            html_url: "https://github.com/Reeti090206/SonarSweep"
          }),
          { status: 200 }
        );
      }
    );

    assert.equal(repo.fullName, "Reeti090206/SonarSweep");
    assert.equal(repo.defaultBranch, "main");

    await assert.rejects(
      () => pushFeatureBranch(".", "main", "main", async () => ({ stdout: "", stderr: "" })),
      /Refused to push protected branch/
    );

    const pushedCalls: string[][] = [];
    await pushFeatureBranch(".", "sonarsweep/bug-1", "main", async (args) => {
      pushedCalls.push([...args]);
      return { stdout: "", stderr: "" };
    });
    assert.deepEqual(pushedCalls, [["push", "-u", "origin", "sonarsweep/bug-1"]]);

    const pr = await createPullRequest(
      { token: "ghp_fake_token", owner: "Reeti090206", repo: "SonarSweep" },
      {
        title: "fix(sonarsweep): resolve BUG-1",
        body: "Automated fix ready for human review.",
        headBranch: "sonarsweep/bug-1",
        baseBranch: "main"
      },
      async (url, init) => {
        assert.equal(String(url), "https://api.github.com/repos/Reeti090206/SonarSweep/pulls");
        assert.equal(init?.method, "POST");
        return new Response(
          JSON.stringify({
            number: 7,
            html_url: "https://github.com/Reeti090206/SonarSweep/pull/7",
            state: "open"
          }),
          { status: 201 }
        );
      }
    );

    assert.equal(pr.number, 7);
    assert.equal(pr.state, "open");
    assert.equal(pr.headBranch, "sonarsweep/bug-1");
  });
});
