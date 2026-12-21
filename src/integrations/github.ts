import { defaultGitRunner, type GitRunner } from "./git.js";
import { trimTrailingSlashes } from "../utils/text.js";

export interface GitHubClientOptions {
  readonly token?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly apiBaseUrl?: string;
}

export interface GitHubRepoInfo {
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly htmlUrl: string;
}

export interface CreatePullRequestInput {
  readonly title: string;
  readonly body: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

export interface GitHubPullRequest {
  readonly number: number;
  readonly htmlUrl: string;
  readonly state: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

function assertGitHubConfig(options: GitHubClientOptions): asserts options is Required<
  Pick<GitHubClientOptions, "token" | "owner" | "repo">
> &
  GitHubClientOptions {
  if (!options.token) {
    throw new Error("GITHUB_TOKEN is required to authenticate with GitHub.");
  }
  if (!options.owner || !options.repo) {
    throw new Error("GITHUB_OWNER and GITHUB_REPO are required to target a GitHub repository.");
  }
}

function buildGitHubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json"
  };
}

/**
 * Reads repository metadata from GitHub REST API.
 */
export async function getRepositoryInfo(
  options: GitHubClientOptions,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubRepoInfo> {
  assertGitHubConfig(options);
  const baseUrl = trimTrailingSlashes(options.apiBaseUrl ?? "https://api.github.com");
  const url = `${baseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;

  const response = await fetchImpl(url, {
    method: "GET",
    headers: buildGitHubHeaders(options.token)
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error(`GitHub authentication failed (HTTP ${response.status}). Check GITHUB_TOKEN permissions.`);
  }
  if (response.status === 404) {
    throw new Error(`GitHub repository ${options.owner}/${options.repo} not found (HTTP 404).`);
  }
  if (!response.ok) {
    throw new Error(`GitHub API request failed with status ${response.status} ${response.statusText}`);
  }

  const data = (await response.json()) as {
    full_name: string;
    default_branch: string;
    private: boolean;
    html_url: string;
  };

  return {
    fullName: data.full_name,
    defaultBranch: data.default_branch,
    isPrivate: Boolean(data.private),
    htmlUrl: data.html_url
  };
}

/**
 * Pushes an isolated feature branch to origin.
 * Security rule: refuses to push directly to main, master, or the configured baseBranch.
 */
export async function pushFeatureBranch(
  cwd: string,
  branchName: string,
  baseBranch: string = "main",
  runGit: GitRunner = defaultGitRunner
): Promise<void> {
  const normalized = branchName.trim();
  if (!normalized || normalized === "main" || normalized === "master" || normalized === baseBranch) {
    throw new Error(`Refused to push protected branch "${branchName}". Only isolated feature branches may be pushed.`);
  }
  await runGit(["push", "-u", "origin", normalized], cwd);
}

/**
 * Creates a Pull Request for human review. Never merges or approves PRs automatically.
 */
export async function createPullRequest(
  options: GitHubClientOptions,
  input: CreatePullRequestInput,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubPullRequest> {
  assertGitHubConfig(options);

  if (
    input.headBranch === input.baseBranch ||
    input.headBranch === "main" ||
    input.headBranch === "master"
  ) {
    throw new Error(`Refused to open PR from protected branch "${input.headBranch}".`);
  }

  const baseUrl = trimTrailingSlashes(options.apiBaseUrl ?? "https://api.github.com");
  const url = `${baseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls`;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGitHubHeaders(options.token),
    body: JSON.stringify({
      title: input.title,
      body: input.body,
      head: input.headBranch,
      base: input.baseBranch
    })
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error(`GitHub PR creation denied (HTTP ${response.status}). Check GITHUB_TOKEN pull_request scope.`);
  }
  if (!response.ok) {
    throw new Error(`GitHub PR creation failed with status ${response.status} ${response.statusText}`);
  }

  const data = (await response.json()) as {
    number: number;
    html_url: string;
    state: string;
  };

  return {
    number: data.number,
    htmlUrl: data.html_url,
    state: data.state,
    headBranch: input.headBranch,
    baseBranch: input.baseBranch
  };
}
