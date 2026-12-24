import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type GitRunner = (args: readonly string[], cwd: string) => Promise<GitCommandResult>;

export const defaultGitRunner: GitRunner = async (args, cwd) => {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], { cwd });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const sanitized = rawMessage.replace(/(AUTHORIZATION:\s*basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]");
    throw new Error(sanitized);
  }
};

/**
 * Sanitizes a SonarQube issue key into a valid Git branch name.
 */
export function makeIssueBranchName(issueKey: string): string {
  let slug = issueKey
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  while (slug.startsWith("-")) slug = slug.slice(1);
  while (slug.endsWith("-")) slug = slug.slice(0, -1);
  slug = slug.slice(0, 60);
  return `sonarsweep/${slug || "issue"}`;
}

export async function getCurrentBranch(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  const res = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  return res.stdout;
}

export async function hasUncommittedChanges(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<boolean> {
  const res = await runGit(["status", "--porcelain"], cwd);
  return res.stdout.length > 0;
}

export async function checkoutNewBranch(
  cwd: string,
  branchName: string,
  baseBranch?: string,
  runGit: GitRunner = defaultGitRunner
): Promise<void> {
  if (baseBranch) {
    await runGit(["checkout", baseBranch], cwd);
  }
  await runGit(["checkout", "-b", branchName], cwd);
}

export async function getDiffStat(cwd: string, runGit: GitRunner = defaultGitRunner): Promise<string> {
  const res = await runGit(["diff", "--stat"], cwd);
  return res.stdout;
}

export async function commitAllChanges(
  cwd: string,
  message: string,
  runGit: GitRunner = defaultGitRunner
): Promise<boolean> {
  const dirty = await hasUncommittedChanges(cwd, runGit);
  if (!dirty) {
    return false;
  }
  await runGit(["add", "-A"], cwd);
  await runGit(["commit", "-m", message], cwd);
  return true;
}
