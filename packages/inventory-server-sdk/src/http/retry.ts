export interface RetryOptions {
  /** Tổng số lần gửi (kể cả lần đầu). */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryOptions = { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 3_000 };

export function normalizeRetry(r: Partial<RetryOptions> | undefined): RetryOptions {
  const out = { ...DEFAULT_RETRY, ...(r ?? {}) };
  if (!Number.isInteger(out.maxAttempts) || out.maxAttempts < 1) throw new TypeError('retry.maxAttempts phải là số nguyên ≥ 1');
  if (!(out.baseDelayMs >= 0) || !(out.maxDelayMs >= 0)) throw new TypeError('retry.baseDelayMs/maxDelayMs phải ≥ 0');
  return out;
}

/** Exponential backoff + full jitter: random() × min(maxDelay, base × 2^(failures−1)). */
export function backoffDelay(failures: number, opts: RetryOptions, random: () => number): number {
  const cap = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** Math.max(0, failures - 1));
  return Math.floor(random() * cap);
}

/** Retry-After (nếu có) là sàn của độ trễ. */
export function retryDelay(failures: number, opts: RetryOptions, random: () => number, retryAfterMs: number | undefined): number {
  const b = backoffDelay(failures, opts, random);
  return retryAfterMs !== undefined ? Math.max(b, retryAfterMs) : b;
}
