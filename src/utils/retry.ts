export interface BackoffOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly onRetry?: (attempt: number, delayMs: number, error: unknown) => void;
}

export class RateLimitError extends Error {
  readonly retryAfterMs?: number;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class TransientNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientNetworkError";
  }
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof RateLimitError || error instanceof TransientNetworkError) {
    return true;
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (code === "MODEL_STREAM_STALLED") {
      return true;
    }
    const msg = error.message.toLowerCase();
    return (
      msg.includes("econnreset") ||
      msg.includes("etimedout") ||
      msg.includes("enotfound") ||
      msg.includes("fetch failed") ||
      msg.includes("network") ||
      msg.includes("model stream stalled") ||
      msg.includes("firstbytetimeoutms") ||
      msg.includes("http 429") ||
      msg.includes("http 502") ||
      msg.includes("http 503") ||
      msg.includes("503") ||
      msg.includes("unavailable") ||
      msg.includes("high demand") ||
      msg.includes("http 504")
    );
  }
  return false;
}

/**
 * Executes an async operation with exponential backoff for transient network and rate-limit errors.
 */
export async function withExponentialBackoff<T>(
  operation: () => Promise<T>,
  options: BackoffOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 15_000;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxRetries || !isRetryableError(error)) {
        throw error;
      }
      attempt += 1;
      const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      const delayMs =
        error instanceof RateLimitError && error.retryAfterMs !== undefined
          ? Math.min(maxDelayMs, Math.max(expDelay, error.retryAfterMs))
          : expDelay;

      options.onRetry?.(attempt, delayMs, error);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
