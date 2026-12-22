import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig, loadDotEnv, validateStartupCredentials } from "./config.js";
import { discoverAccessibleRepositories, parseGitHubRepoUrl } from "./integrations/github.js";
import {
  getDefaultMultiRepoConfigPath,
  loadMultiRepoConfigFile,
  resolveConfiguredRepos
} from "./multi-repo-config.js";
import { listMultiRepoRuns, runMultiRepoNightShift } from "./orchestrator/multi-repo.js";
import type { RepoScanTarget } from "./types.js";
import {
  getMultiRepoBaseDir,
  readActiveWorker,
  startDetachedMultiRepoWorker,
  stopMultiRepoWorker
} from "./worker/process-manager.js";

function parseArgs(argv: readonly string[]): Record<string, string | boolean> {
  const parsed: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      parsed[key] = next;
      i += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const baseDir = getMultiRepoBaseDir();

  if (args.status) {
    const worker = readActiveWorker(baseDir);
    const runs = listMultiRepoRuns(baseDir);
    console.log("Worker:", worker ?? "none");
    console.log("Recent runs:", runs.slice(0, 5).map((r) => ({ runId: r.runId, status: r.status, completed: r.completedRepos.length, failed: r.failedRepos.length, pending: r.pendingRepos.length })));
    return;
  }

  if (args.stop) {
    const signalPath = stopMultiRepoWorker(baseDir);
    console.log(`Graceful stop requested via ${signalPath}`);
    return;
  }

  const explicitConfigPath =
    typeof args.config === "string" ? path.resolve(process.cwd(), args.config) : undefined;
  const defaultConfigPath = getDefaultMultiRepoConfigPath();
  const activeConfigFile =
    explicitConfigPath && existsSync(explicitConfigPath)
      ? loadMultiRepoConfigFile(explicitConfigPath)
      : !args.repos && !args.all && existsSync(defaultConfigPath)
        ? loadMultiRepoConfigFile(defaultConfigPath)
        : undefined;

  if (args.competition) {
    process.env.COMPETITION_MODE = "true";
  } else if (args.duration && typeof args.duration === "string") {
    process.env.RUN_DURATION_MINUTES = args.duration;
  } else if (activeConfigFile?.durationMinutes) {
    process.env.RUN_DURATION_MINUTES = String(activeConfigFile.durationMinutes);
  }
  if (args.concurrency && typeof args.concurrency === "string") {
    process.env.SONARSWEEP_MAX_CONCURRENCY = args.concurrency;
  } else if (activeConfigFile?.maxConcurrency) {
    process.env.SONARSWEEP_MAX_CONCURRENCY = String(activeConfigFile.maxConcurrency);
  }

  const config = loadConfig();
  validateStartupCredentials(config, { requireGitHub: true });

  const runId =
    (typeof args["run-id"] === "string" ? args["run-id"] : undefined) ??
    `multi-${new Date().toISOString().replace(/[:.]/g, "-")}`;

  if (args.discover) {
    const repos = await discoverAccessibleRepositories({ token: config.githubToken });
    console.log(`Discovered ${repos.length} accessible repositories:`);
    for (const r of repos) {
      console.log(`- ${r.fullName} (${r.isPrivate ? "private" : "public"}) -> ${r.htmlUrl}`);
    }
    return;
  }

  if (args.detach) {
    const forwardArgs: string[] = [];
    if (typeof args.config === "string") forwardArgs.push("--config", args.config);
    if (typeof args.repos === "string") forwardArgs.push("--repos", args.repos);
    if (args.all) forwardArgs.push("--all");
    if (args.resume) forwardArgs.push("--resume");
    if (args["retry-failed"]) forwardArgs.push("--retry-failed");
    if (args.competition) forwardArgs.push("--competition");
    if (typeof args.duration === "string") forwardArgs.push("--duration", args.duration);
    if (typeof args.concurrency === "string") forwardArgs.push("--concurrency", args.concurrency);

    const worker = startDetachedMultiRepoWorker({ runId, cliArgs: forwardArgs, baseDir });
    console.log(`Started detached background worker PID=${worker.pid} for runId=${worker.runId}`);
    console.log(`Worker log: ${worker.logPath}`);
    return;
  }

  let selectedRepos: RepoScanTarget[] = [];
  const isResumeOrRetry = Boolean(args.resume || args["retry-failed"]);

  if (!isResumeOrRetry) {
    const accessible = await discoverAccessibleRepositories({ token: config.githubToken });
    if (args.all) {
      selectedRepos = accessible.filter((r) => r.permissions.pull);
    } else if (typeof args.repos === "string") {
      const requested = args.repos
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const byName = new Map(accessible.map((r) => [r.fullName.toLowerCase(), r]));
      for (const entry of requested) {
        const normalized = entry.includes("github.com")
          ? (() => {
              const p = parseGitHubRepoUrl(entry);
              return `${p.owner}/${p.repo}`;
            })()
          : entry;
        const match = byName.get(normalized.toLowerCase());
        if (!match) {
          throw new Error(`Repository "${entry}" was not found or is not accessible with your GITHUB_TOKEN.`);
        }
        selectedRepos.push(match);
      }
    } else if (activeConfigFile) {
      selectedRepos = resolveConfiguredRepos(activeConfigFile, accessible);
    } else if (config.githubOwner && config.githubRepo) {
      const fullName = `${config.githubOwner}/${config.githubRepo}`;
      selectedRepos = [
        {
          fullName,
          owner: config.githubOwner,
          repo: config.githubRepo,
          htmlUrl: config.githubRepoUrl ?? `https://github.com/${fullName}`,
          defaultBranch: config.baseBranch,
          sonarQubeProjectKey: config.sonarQubeProjectKey
        }
      ];
    } else {
      throw new Error("Specify --repos owner/repo1,owner/repo2 or --all.");
    }
  }

  const targetRunId =
    isResumeOrRetry && typeof args["run-id"] !== "string"
      ? listMultiRepoRuns(baseDir)[0]?.runId
      : runId;

  if (!targetRunId) {
    throw new Error("No multi-repo run found to resume or retry.");
  }

  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());

  const continuous = Boolean(
    config.competitionMode ||
      (!args.once && (args.continuous || args.duration || activeConfigFile?.durationMinutes))
  );

  const result = await runMultiRepoNightShift({
    config,
    repos: selectedRepos,
    runId: targetRunId,
    resume: Boolean(args.resume),
    retryFailedOnly: Boolean(args["retry-failed"]),
    continuous,
    signal: controller.signal
  });

  console.log(`\nMulti-repo run complete: ${result.runId}`);
  console.log(`Summary report: ${result.summaryFilePath}`);
  console.log(JSON.stringify(result.summary, null, 2));
}

main().catch((error) => {
  console.error("Multi-repo CLI failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
