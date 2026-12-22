/**
 * Linear-time helper to strip trailing forward slashes without regex backtracking.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Linear-time helper to strip ```json ... ``` markdown fences from LLM responses.
 */
export function stripMarkdownCodeFence(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline !== -1) {
      text = text.slice(firstNewline + 1);
    } else {
      text = text.slice(3);
    }
  }
  if (text.endsWith("```")) {
    text = text.slice(0, -3);
  }
  return text.trim();
}

/**
 * Sanitizes untrusted values before writing them to logs to prevent log injection
 * (removes CR, LF, and other ASCII control characters).
 */
export function sanitizeLogValue(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      cleaned += " ";
    } else {
      cleaned += raw[i];
    }
  }
  return cleaned;
}
