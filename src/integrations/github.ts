import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { parseRetryAfterMs, RateLimitError, TransientNetworkError, withExponentialBackoff } from "../utils/retry.js";
import { trimTrailingSlashes } from "../utils/text.js";
import { defaultGitRunner, type GitRunner } from "./git.js";

export interface DiscoveredGitHubRepo {
  readonly fullName: string;
  readonly owner: string;
  readonly repo: string;
  readonly htmlUrl: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly permissions: {
    readonly admin: boolean;
    readonly push: boolean;
    readonly pull: boolean;
  };
}

export interface GitHubClientOptions {
  readonly token?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly apiBaseUrl?: string;
}

/**
 * Parses a GitHub repository URL (HTTPS or SSH) into { owner, repo }.
 */
export function parseGitHubRepoUrl(rawUrl: string): { owner: string; repo: string } {
  const trimmed = rawUrl.trim();
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid GITHUB_REPO_URL: "${rawUrl}". Expected https://github.com/<owner>/<repo>.`);
  }

  if (!parsed.hostname.toLowerCase().endsWith("github.com")) {
    throw new Error(`Unsupported GitHub host in GITHUB_REPO_URL: "${parsed.hostname}".`);
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new Error(`Invalid GITHUB_REPO_URL: "${rawUrl}". Expected https://github.com/<owner>/<repo>.`);
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  return { owner, repo };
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

/**
 * Clones or updates a GitHub repository (including private repositories) into an isolated
 * workspace directory without ever storing GITHUB_TOKEN inside .git/config.
 */
export async function ensureLocalRepoCheckout(
  options: {
    readonly repoUrl: string;
    readonly workspaceDir: string;
    readonly baseBranch: string;
    readonly token?: string;
  },
  runGit: GitRunner = defaultGitRunner
): Promise<string> {
  const { owner, repo } = parseGitHubRepoUrl(options.repoUrl);
  const cleanUrl = `https://github.com/${owner}/${repo}.git`;
  const authHeaderArgs = options.token
    ? [
        "-c",
        `http.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${options.token}`).toString("base64")}`
      ]
    : [];

  mkdirSync(path.dirname(options.workspaceDir), { recursive: true });

  if (!existsSync(path.join(options.workspaceDir, ".git"))) {
    await runGit([...authHeaderArgs, "clone", "--branch", options.baseBranch, cleanUrl, options.workspaceDir], path.dirname(options.workspaceDir));
  } else {
    await runGit([...authHeaderArgs, "fetch", "origin", options.baseBranch], options.workspaceDir);
    await runGit(["checkout", options.baseBranch], options.workspaceDir);
  }

  return options.workspaceDir;
}

interface RawGitHubRepoItem {
  full_name: string;
  name: string;
  owner?: { login?: string };
  html_url: string;
  clone_url: string;
  default_branch?: string;
  private?: boolean;
  permissions?: {
    admin?: boolean;
    push?: boolean;
    pull?: boolean;
  };
}

/**
 * Discovers GitHub repositories accessible to the authenticated token (public & private).
 * Respects GitHub rate limits (HTTP 429 / 403) and retries transient failures.
 */
export async function discoverAccessibleRepositories(
  options: {
    readonly token?: string;
    readonly apiBaseUrl?: string;
    readonly maxPages?: number;
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
  },
  fetchImpl: typeof fetch = fetch
): Promise<DiscoveredGitHubRepo[]> {
  if (!options.token) {
    throw new Error("GITHUB_TOKEN is required to discover accessible GitHub repositories.");
  }

  const baseUrl = trimTrailingSlashes(options.apiBaseUrl ?? "https://api.github.com");
  const maxPages = options.maxPages ?? 5;
  const discovered: DiscoveredGitHubRepo[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${baseUrl}/user/repos?per_page=100&page=${page}&affiliation=owner,collaborator,organization_member&sort=updated`;

    const items = await withExponentialBackoff(
      async () => {
        const response = await fetchImpl(url, {
          method: "GET",
          headers: buildGitHubHeaders(options.token!)
        });

        if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
          const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
          throw new RateLimitError(`GitHub rate limit reached (HTTP ${response.status}).`, retryAfter);
        }
        if (response.status >= 500) {
          throw new TransientNetworkError(`GitHub API temporary error (HTTP ${response.status}).`);
        }
        if (response.status === 401 || response.status === 403) {
          throw new Error(`GitHub authentication failed (HTTP ${response.status}). Check GITHUB_TOKEN.`);
        }
        if (!response.ok) {
          throw new Error(`GitHub repository discovery failed with HTTP ${response.status} ${response.statusText}`);
        }
        return (await response.json()) as RawGitHubRepoItem[];
      },
      { maxRetries: options.maxRetries ?? 3, baseDelayMs: options.baseDelayMs ?? 250 }
    );

    for (const item of items) {
      const owner = item.owner?.login ?? item.full_name.split("/")[0] ?? "";
      discovered.push({
        fullName: item.full_name,
        owner,
        repo: item.name,
        htmlUrl: item.html_url,
        cloneUrl: item.clone_url,
        defaultBranch: item.default_branch ?? "main",
        isPrivate: Boolean(item.private),
        permissions: {
          admin: Boolean(item.permissions?.admin),
          push: Boolean(item.permissions?.push),
          pull: item.permissions?.pull ?? true
        }
      });
    }

    if (items.length < 100) {
      break;
    }
  }

  return discovered;
}
