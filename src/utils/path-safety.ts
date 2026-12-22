import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

export class SafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafePathError";
  }
}

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]{1,200}$/;

/**
 * Validates a single path segment identifier (e.g., runId or repository slug).
 * Rejects empty strings, path separators, traversal sequences, null bytes, and special characters.
 */
export function assertSafeIdentifier(value: string, label: string = "identifier"): string {
  if (!value || typeof value !== "string") {
    throw new SafePathError(`Invalid ${label}.`);
  }
  if (
    value.includes("\0") ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".." ||
    value.includes("..")
  ) {
    throw new SafePathError(`Invalid ${label}.`);
  }
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new SafePathError(`Invalid ${label}.`);
  }
  return value;
}

/**
 * Resolves a path strictly inside `rootDir` and verifies containment, including symlink resolution.
 */
export function resolveSafePath(rootDir: string, ...segments: string[]): string {
  const resolvedRoot = path.resolve(rootDir);
  for (const segment of segments) {
    if (
      !segment ||
      segment.includes("\0") ||
      segment.includes("..") ||
      path.isAbsolute(segment) ||
      segment.includes("/") ||
      segment.includes("\\")
    ) {
      throw new SafePathError("Invalid path segment.");
    }
  }

  const candidate = path.resolve(resolvedRoot, ...segments);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (candidate !== resolvedRoot && !candidate.startsWith(rootPrefix)) {
    throw new SafePathError("Path escapes permitted root directory.");
  }

  if (existsSync(resolvedRoot)) {
    const realRoot = realpathSync(resolvedRoot);
    const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

    if (existsSync(candidate)) {
      const realCandidate = realpathSync(candidate);
      if (realCandidate !== realRoot && !realCandidate.startsWith(realRootPrefix)) {
        throw new SafePathError("Symlink escapes permitted root directory.");
      }
    } else {
      // Check nearest existing ancestor to prevent symlinked parent directory escapes
      let ancestor = path.dirname(candidate);
      while (ancestor.length >= resolvedRoot.length && !existsSync(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
      if (existsSync(ancestor)) {
        const realAncestor = realpathSync(ancestor);
        if (realAncestor !== realRoot && !realAncestor.startsWith(realRootPrefix)) {
          throw new SafePathError("Ancestor symlink escapes permitted root directory.");
        }
      }
    }
  }

  return candidate;
}
