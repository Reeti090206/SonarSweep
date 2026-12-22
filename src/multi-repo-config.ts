import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseGitHubRepoUrl, type DiscoveredGitHubRepo } from "./integrations/github.js";
import type { RepoScanTarget } from "./types.js";

export type MultiRepoSelectionMode = "single" | "selected" | "all";

export interface MultiRepoEntryConfig {
  readonly fullName?: string;
  readonly url?: string;
  readonly sonarQubeProjectKey?: string;
  readonly sonarQubeUrl?: string;
  readonly sonarQubeOrganization?: string;
  readonly sonarQubeTokenEnv?: string;
  readonly githubTokenEnv?: string;
  readonly defaultBranch?: string;
  readonly includePrivate?: boolean;
}

export interface MultiRepoConfigFile {
  readonly mode: MultiRepoSelectionMode;
  readonly allowPrivate: boolean;
  readonly durationMinutes?: number;
  readonly maxConcurrency?: number;
  readonly repositories: readonly MultiRepoEntryConfig[];
}

export function getDefaultMultiRepoConfigPath(cwd: string = process.cwd()): string {
  return path.resolve(cwd, "sonarsweep.repos.json");
}

function normalizeEntryFullName(entry: MultiRepoEntryConfig): string {
  if (entry.fullName && entry.fullName.trim().length > 0) {
    return entry.fullName.trim();
  }
  if (entry.url && entry.url.trim().length > 0) {
    const parsed = parseGitHubRepoUrl(entry.url.trim());
    return `${parsed.owner}/${parsed.repo}`;
  }
  throw new Error("Each repository entry in multi-repo config must specify 'fullName' or 'url'.");
}

export function loadMultiRepoConfigFile(configPath: string): MultiRepoConfigFile {
  if (!existsSync(configPath)) {
    throw new Error(`Multi-repository config file not found: ${configPath}`);
  }

  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<MultiRepoConfigFile>;
  const mode = parsed.mode ?? "selected";
  if (mode !== "single" && mode !== "selected" && mode !== "all") {
    throw new Error(`Invalid multi-repo config mode: "${String(mode)}". Expected "single", "selected", or "all".`);
  }

  const allowPrivate = parsed.allowPrivate ?? true;
  const repositories = Array.isArray(parsed.repositories) ? parsed.repositories : [];

  if (mode !== "all" && repositories.length === 0) {
    throw new Error(`Multi-repo config mode "${mode}" requires at least one entry in "repositories".`);
  }

  return {
    mode,
    allowPrivate,
    durationMinutes: parsed.durationMinutes,
    maxConcurrency: parsed.maxConcurrency,
    repositories
  };
}

export function resolveConfiguredRepos(
  configFile: MultiRepoConfigFile,
  accessibleRepos: readonly DiscoveredGitHubRepo[]
): RepoScanTarget[] {
  const byName = new Map(accessibleRepos.map((repo) => [repo.fullName.toLowerCase(), repo]));

  if (configFile.mode === "all") {
    return accessibleRepos
      .filter((repo) => repo.permissions.pull && (configFile.allowPrivate || !repo.isPrivate))
      .map((repo) => ({ ...repo }));
  }

  const entries =
    configFile.mode === "single" ? configFile.repositories.slice(0, 1) : configFile.repositories;

  const selected: RepoScanTarget[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const fullName = normalizeEntryFullName(entry);
    const key = fullName.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    const match = byName.get(key);
    if (!match) {
      throw new Error(
        `Configured repository "${fullName}" was not found or is not accessible with your GITHUB_TOKEN.`
      );
    }
    if (!match.permissions.pull) {
      throw new Error(`Configured repository "${fullName}" does not grant pull access.`);
    }
    if (match.isPrivate && !configFile.allowPrivate && !entry.includePrivate) {
      throw new Error(
        `Configured repository "${fullName}" is private, but allowPrivate is false in sonarsweep.repos.json.`
      );
    }

    seen.add(key);
    selected.push({
      ...match,
      defaultBranch: entry.defaultBranch?.trim() || match.defaultBranch,
      ...(entry.sonarQubeProjectKey?.trim()
        ? { sonarQubeProjectKey: entry.sonarQubeProjectKey.trim() }
        : {}),
      ...(entry.sonarQubeUrl?.trim() ? { sonarQubeUrl: entry.sonarQubeUrl.trim() } : {}),
      ...(entry.sonarQubeOrganization?.trim()
        ? { sonarQubeOrganization: entry.sonarQubeOrganization.trim() }
        : {}),
      ...(entry.sonarQubeTokenEnv?.trim()
        ? { sonarQubeTokenEnv: entry.sonarQubeTokenEnv.trim() }
        : {}),
      ...(entry.githubTokenEnv?.trim() ? { githubTokenEnv: entry.githubTokenEnv.trim() } : {})
    });
  }

  return selected;
}
