import { createError, errorFromResponse, InventoryError, InventoryUnavailableError } from '../errors.js';
import { retryDelay, type RetryOptions } from './retry.js';
import type { HttpResponse, Transport } from './transport.js';

export interface SdkLogger {
  debug?(msg: string, data?: Record<string, unknown>): void;
  warn?(msg: string, data?: Record<string, unknown>): void;
  error?(msg: string, data?: Record<string, unknown>): void;
}

/** Phần dùng chung của mọi request (client + TokenManager). now/sleep/random thay được để test. */
export interface Runtime {
  transport: Transport;
  retry: RetryOptions;
  timeoutMs: number;
  logger?: SdkLogger;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  random(): number;
}

export interface OutgoingRequest {
  method: string;
  url: string;
  /** Header cố định cho mọi lần gửi (gồm X-Request-Id, Idempotency-Key). */
  headers: Record<string, string>;
  body?: string;
}

export interface ExecuteOptions {
  requestId: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Header bổ sung tính lại mỗi lần gửi (Authorization). */
  prepare?: () => Promise<Record<string, string>>;
  /** 401 TOKEN_EXPIRED: bỏ token đã dùng; SDK gửi lại đúng một lần (không tính vào maxAttempts). */
  onTokenExpired?: (sentHeaders: Record<string, string>) => void;
  /** Dùng cho log (không bao giờ log header/body). */
  label: string;
}

export function abortedError(requestId: string, cause?: unknown): InventoryError {
  return new InventoryUnavailableError({ code: 'ABORTED', message: 'Request đã bị hủy (AbortSignal)', status: 0, requestId, retryable: false, cause });
}

/** Chờ promise nhưng dừng ngay khi signal hủy (kể cả khi promise không tự tôn trọng signal). */
export function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined, onAbort: () => unknown): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(onAbort());
  return new Promise<T>((resolve, reject) => {
    const listener = () => reject(onAbort());
    signal.addEventListener('abort', listener, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', listener);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', listener);
        reject(e);
      },
    );
  });
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sendOnce(rt: Runtime, req: OutgoingRequest, headers: Record<string, string>, timeoutMs: number, opts: ExecuteOptions): Promise<HttpResponse> {
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timer.signal, opts.signal]) : timer.signal;
  const toError = (cause?: unknown): InventoryError => {
    if (opts.signal?.aborted) return abortedError(opts.requestId, cause);
    if (timer.signal.aborted) {
      return new InventoryUnavailableError({ code: 'TIMEOUT', message: 'Hết thời gian chờ sau ' + timeoutMs + 'ms', status: 0, requestId: opts.requestId, retryable: true, cause });
    }
    return new InventoryUnavailableError({ code: 'NETWORK_ERROR', message: 'Lỗi kết nối tới Inventory API', status: 0, requestId: opts.requestId, retryable: true, cause });
  };
  try {
    return await abortable(rt.transport({ method: req.method, url: req.url, headers, body: req.body, signal }), signal, () => toError());
  } catch (e) {
    throw e instanceof InventoryError ? e : toError(e);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Tổng thời gian tối đa của một lời gọi: timeoutMs × maxAttempts cho các lần gửi + maxDelayMs × (maxAttempts − 1) cho backoff
 * (SDK_DESIGN §5 chỉ tính phần gửi; cộng thêm phần chờ để lần gửi bị timeout vẫn còn chỗ retry).
 */
export function totalBudgetMs(retry: RetryOptions, timeoutMs: number): number {
  return timeoutMs * retry.maxAttempts + retry.maxDelayMs * (retry.maxAttempts - 1);
}

/**
 * Vòng retry (SDK_DESIGN §5): retry khi lỗi mạng, timeout, 408/429/502/503/504; backoff exponential + full jitter,
 * Retry-After là sàn (vượt tổng thời gian còn lại ⇒ ném lỗi ngay, kèm retryAfterMs); timeout mỗi lần gửi; tổng thời gian ≤ totalBudgetMs.
 * Người gọi chịu trách nhiệm chỉ dùng hàm này cho request an toàn để gửi lại (GET hoặc mutation có Idempotency-Key).
 */
export async function execute(rt: Runtime, req: OutgoingRequest, opts: ExecuteOptions): Promise<HttpResponse> {
  const { maxAttempts } = rt.retry;
  const deadline = rt.now() + totalBudgetMs(rt.retry, opts.timeoutMs);
  let failures = 0;
  let refreshed = false;
  for (;;) {
    if (opts.signal?.aborted) throw abortedError(opts.requestId, opts.signal.reason);
    const extra = opts.prepare ? await abortable(opts.prepare(), opts.signal, () => abortedError(opts.requestId)) : {};
    const headers = { ...req.headers, ...extra };
    const remaining = deadline - rt.now();
    let error: InventoryError;
    if (remaining <= 0) {
      error = new InventoryUnavailableError({ code: 'TIMEOUT', message: 'Hết tổng thời gian chờ', status: 0, requestId: opts.requestId, retryable: false });
      throw error;
    }
    try {
      const res = await sendOnce(rt, req, headers, Math.min(opts.timeoutMs, remaining), opts);
      if (res.status >= 200 && res.status < 300) return res;
      if (res.status < 400) {
        throw createError({ code: 'INVALID_RESPONSE', message: 'Response không mong đợi: HTTP ' + res.status, status: res.status, requestId: res.headers['x-request-id'] ?? opts.requestId, retryable: false });
      }
      error = errorFromResponse(res.status, res.body, res.headers, opts.requestId, rt.now());
      if (error.code === 'TOKEN_EXPIRED' && opts.onTokenExpired && !refreshed) {
        refreshed = true;
        opts.onTokenExpired(headers);
        rt.logger?.debug?.('inventory-sdk: token hết hạn, lấy token mới và gửi lại', { request: opts.label, requestId: opts.requestId });
        continue;
      }
    } catch (e) {
      if (!(e instanceof InventoryError)) throw e;
      error = e;
    }
    failures += 1;
    if (!error.retryable || failures >= maxAttempts) throw error;
    const delay = retryDelay(failures, rt.retry, rt.random, error.retryAfterMs);
    if (rt.now() + delay >= deadline) throw error;
    rt.logger?.debug?.('inventory-sdk: retry', { request: opts.label, requestId: opts.requestId, attempt: failures + 1, delayMs: delay, code: error.code, status: error.status });
    try {
      await rt.sleep(delay, opts.signal);
    } catch (e) {
      throw abortedError(opts.requestId, e);
    }
  }
}
