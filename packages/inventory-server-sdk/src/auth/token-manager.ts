import { randomUUID } from 'node:crypto';
import { createError } from '../errors.js';
import { execute, type Runtime } from '../http/executor.js';

export interface TokenManagerOptions {
  /** URL đầy đủ của POST /v1/oauth/token. */
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scopes?: readonly string[];
  userAgent: string;
}

/** Làm mới khi còn dưới 60s (hoặc nửa TTL nếu TTL ngắn). */
export const REFRESH_MARGIN_MS = 60_000;

/**
 * SDK_DESIGN §4: client_credentials, cache trong bộ nhớ, single-flight (nhiều request đồng thời chỉ gọi token endpoint một lần).
 * Secret giữ ở private field; không xuất hiện trong lỗi, log, toJSON.
 */
export class TokenManager {
  readonly #opts: TokenManagerOptions;
  readonly #rt: Runtime;
  #token: { value: string; refreshAt: number; expiresAt: number } | undefined;
  #inflight: Promise<string> | undefined;
  /** Số lần đã gọi token endpoint thành công (quan sát/test). */
  fetchCount = 0;

  constructor(opts: TokenManagerOptions, rt: Runtime) {
    this.#opts = opts;
    this.#rt = rt;
  }

  async getToken(): Promise<string> {
    const t = this.#token;
    if (t && this.#rt.now() < t.refreshAt) return t.value;
    if (!this.#inflight) {
      this.#inflight = this.#fetch().finally(() => {
        this.#inflight = undefined;
      });
    }
    return this.#inflight;
  }

  /** Bỏ token nếu nó vẫn là token đang cache (request khác có thể đã làm mới rồi). */
  invalidate(token: string): void {
    if (this.#token?.value === token) this.#token = undefined;
  }

  async #fetch(): Promise<string> {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.#opts.clientId, client_secret: this.#opts.clientSecret });
    if (this.#opts.scopes?.length) form.set('scope', this.#opts.scopes.join(' '));
    const requestId = randomUUID();
    const started = this.#rt.now();
    const res = await execute(
      this.#rt,
      {
        method: 'POST',
        url: this.#opts.tokenUrl,
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': this.#opts.userAgent, 'x-request-id': requestId },
        body: form.toString(),
      },
      { requestId, timeoutMs: this.#rt.timeoutMs, label: 'POST /v1/oauth/token' },
    );
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = JSON.parse(res.body) as typeof body;
    } catch {
      body = {};
    }
    if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number' || !(body.expires_in > 0)) {
      throw createError({ code: 'INVALID_RESPONSE', message: 'Token endpoint trả response không hợp lệ', status: res.status, requestId, retryable: false });
    }
    const ttlMs = body.expires_in * 1000;
    const margin = Math.min(REFRESH_MARGIN_MS, ttlMs / 2);
    this.#token = { value: body.access_token, expiresAt: started + ttlMs, refreshAt: started + ttlMs - margin };
    this.fetchCount += 1;
    return body.access_token;
  }

  toJSON() {
    return { clientId: this.#opts.clientId, scopes: this.#opts.scopes, hasToken: this.#token !== undefined };
  }
}
