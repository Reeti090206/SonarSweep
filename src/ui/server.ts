import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadConfig, loadDotEnv, redactSecrets } from "../config.js";
import { discoverAccessibleRepositories } from "../integrations/github.js";
import { listMultiRepoRuns, loadMultiRepoRunState } from "../orchestrator/multi-repo.js";
import type { RepoScanTarget } from "../types.js";
import { assertSafeIdentifier, resolveSafePath, SafePathError } from "../utils/path-safety.js";
import {
  getMultiRepoBaseDir,
  readActiveWorker,
  startDetachedMultiRepoWorker,
  stopMultiRepoWorker
} from "../worker/process-manager.js";

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function readJsonFileSafe(filePath: string): unknown | null {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

export function createDashboardServer(
  port: number = Number(process.env.PORT || 4310),
  baseDirOverride?: string
): http.Server {
  const baseDir = path.resolve(baseDirOverride ?? getMultiRepoBaseDir());
  const htmlPath = path.resolve(process.cwd(), "src", "ui", "dashboard.html");

  const server = http.createServer(async (req, res) => {
    loadDotEnv();
    const config = loadConfig();
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(readFileSync(htmlPath, "utf8"));
        return;
      }

      if (req.method === "GET" && pathname === "/api/repos") {
        const repos = await discoverAccessibleRepositories({ token: config.githubToken });
        sendJson(res, 200, { repos });
        return;
      }

      if (req.method === "GET" && pathname === "/api/runs") {
        sendJson(res, 200, {
          worker: readActiveWorker(baseDir),
          runs: listMultiRepoRuns(baseDir)
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/runs/start") {
        const body = await readJsonBody(req);
        const repos = (body.repos as RepoScanTarget[] | undefined) ?? [];
        if (repos.length === 0) {
          sendJson(res, 400, { error: "At least one repository must be selected." });
          return;
        }
        const duration = Number(body.durationMinutes ?? config.runDurationMinutes);
        const concurrency = Number(body.concurrency ?? config.maxConcurrency);
        const runId = `multi-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        const repoNames = repos.map((r) => r.fullName).join(",");

        const worker = startDetachedMultiRepoWorker({
          runId,
          cliArgs: ["--repos", repoNames, "--duration", String(duration), "--concurrency", String(concurrency)],
          baseDir
        });
        sendJson(res, 202, { runId, worker });
        return;
      }

      if (req.method === "POST" && pathname === "/api/runs/stop") {
        const signalPath = stopMultiRepoWorker(baseDir);
        sendJson(res, 200, { stopped: true, signalPath });
        return;
      }

      const runMatch = /^\/api\/runs\/([^/]+)(?:\/(.+))?$/.exec(pathname);
      if (runMatch) {
        let rawRunId: string;
        try {
          rawRunId = decodeURIComponent(runMatch[1]);
        } catch {
          sendJson(res, 400, { error: "Invalid run identifier." });
          return;
        }
        const runId = assertSafeIdentifier(rawRunId, "run identifier");
        const subRoute = runMatch[2];
        const runDir = resolveSafePath(baseDir, runId);

        if (req.method === "GET" && !subRoute) {
          const state = loadMultiRepoRunState(runDir);
          if (!state) {
            sendJson(res, 404, { error: "Resource not found." });
            return;
          }
          sendJson(res, 200, state);
          return;
        }

        if (req.method === "GET" && subRoute === "summary") {
          const summaryPath = resolveSafePath(runDir, "summary.json");
          const summary = readJsonFileSafe(summaryPath);
          if (summary === null) {
            sendJson(res, 404, { error: "Resource not found." });
            return;
          }
          sendJson(res, 200, summary);
          return;
        }

        if (req.method === "GET" && subRoute?.startsWith("repos/")) {
          let rawSlug: string;
          try {
            rawSlug = decodeURIComponent(subRoute.slice("repos/".length));
          } catch {
            sendJson(res, 400, { error: "Invalid repository identifier." });
            return;
          }
          const slug = assertSafeIdentifier(rawSlug, "repository identifier");
          const repoReportPath = resolveSafePath(runDir, "repos", `${slug}.json`);
          const report = readJsonFileSafe(repoReportPath);
          if (report === null) {
            sendJson(res, 404, { error: "Resource not found." });
            return;
          }
          sendJson(res, 200, report);
          return;
        }

        if (req.method === "POST" && subRoute === "resume") {
          const worker = startDetachedMultiRepoWorker({
            runId,
            cliArgs: ["--resume"],
            baseDir
          });
          sendJson(res, 202, { runId, worker });
          return;
        }

        if (req.method === "POST" && subRoute === "retry-failed") {
          const worker = startDetachedMultiRepoWorker({
            runId,
            cliArgs: ["--retry-failed"],
            baseDir
          });
          sendJson(res, 202, { runId, worker });
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof SafePathError) {
        sendJson(res, 400, { error: "Invalid request path." });
        return;
      }
      const raw = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: redactSecrets(raw, config) });
    }
  });

  server.listen(port, () => {
    console.log(`SonarSweep Dashboard running at http://localhost:${port}`);
  });

  return server;
}

if (process.argv[1] && process.argv[1].endsWith("server.ts")) {
  createDashboardServer();
}
