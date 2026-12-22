import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { requestNightShiftStop } from "../orchestrator/night-shift.js";

export interface WorkerInfo {
  readonly pid: number;
  readonly runId: string;
  readonly startedAt: string;
  readonly logPath: string;
}

export function getMultiRepoBaseDir(cwd: string = process.cwd()): string {
  return path.resolve(cwd, "runs", "multi-repo");
}

export function getWorkerPidFile(baseDir: string = getMultiRepoBaseDir()): string {
  return path.join(baseDir, "worker.json");
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readActiveWorker(baseDir: string = getMultiRepoBaseDir()): (WorkerInfo & { alive: boolean }) | undefined {
  const pidFile = getWorkerPidFile(baseDir);
  if (!existsSync(pidFile)) return undefined;
  const info = JSON.parse(readFileSync(pidFile, "utf8")) as WorkerInfo;
  return { ...info, alive: isProcessAlive(info.pid) };
}

/**
 * Spawns a detached background worker process for multi-hour autonomous runs
 * so the user does not need to keep a terminal window open.
 */
export function startDetachedMultiRepoWorker(options: {
  readonly runId: string;
  readonly cliArgs: readonly string[];
  readonly baseDir?: string;
  readonly cwd?: string;
}): WorkerInfo {
  const cwd = options.cwd ?? process.cwd();
  const baseDir = options.baseDir ?? getMultiRepoBaseDir(cwd);
  mkdirSync(baseDir, { recursive: true });

  const logPath = path.join(baseDir, `${options.runId}-worker.log`);
  const outFd = openSync(logPath, "a");
  const tsxBin = path.resolve(cwd, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
  const cliScript = path.resolve(cwd, "src", "multi-repo-cli.ts");

  const child = spawn(tsxBin, [cliScript, ...options.cliArgs, "--run-id", options.runId], {
    cwd,
    detached: true,
    stdio: ["ignore", outFd, outFd],
    shell: process.platform === "win32"
  });
  child.unref();

  if (!child.pid) {
    throw new Error("Failed to spawn detached multi-repo worker process.");
  }

  const info: WorkerInfo = {
    pid: child.pid,
    runId: options.runId,
    startedAt: new Date().toISOString(),
    logPath
  };
  writeFileSync(getWorkerPidFile(baseDir), JSON.stringify(info, null, 2), "utf8");
  return info;
}

export function stopMultiRepoWorker(baseDir: string = getMultiRepoBaseDir()): string {
  const signalPath = requestNightShiftStop(baseDir);
  const pidFile = getWorkerPidFile(baseDir);
  if (existsSync(pidFile)) {
    const info = JSON.parse(readFileSync(pidFile, "utf8")) as WorkerInfo;
    if (!isProcessAlive(info.pid)) {
      rmSync(pidFile, { force: true });
    }
  }
  return signalPath;
}
