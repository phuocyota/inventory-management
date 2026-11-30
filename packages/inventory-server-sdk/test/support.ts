import type { HttpRequest, HttpResponse, InventoryClientOptions } from '../src/index.js';
import { InventoryClient } from '../src/index.js';

export const TENANT = '0190a000-0000-7000-8000-000000000001';
export const SECRET = 'inv_cs_super-secret-value';

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? '' : JSON.stringify(body) };
}

export function apiError(status: number, code: string, extra: { details?: unknown; headers?: Record<string, string>; requestId?: string } = {}): HttpResponse {
  return json(status, { error: { code, message: 'msg ' + code, details: extra.details, requestId: extra.requestId } }, extra.headers);
}

export type Handler = (req: HttpRequest, callNo: number) => HttpResponse | Promise<HttpResponse>;

export interface Harness {
  client: InventoryClient;
  api: HttpRequest[];
  token: HttpRequest[];
  delays: number[];
  clock: { now: number };
}

/**
 * Transport giả: /v1/oauth/token trả token "tok-<n>" (TTL mặc định 600s) trừ khi tokenHandler ghi đè; mọi request khác qua handler.
 * Đồng hồ giả: sleep(ms) chỉ cộng giờ.
 */
export function harness(handler: Handler, opts: Partial<InventoryClientOptions> & { tokenHandler?: Handler; ttl?: number } = {}): Harness {
  const api: HttpRequest[] = [];
  const token: HttpRequest[] = [];
  const delays: number[] = [];
  const clock = { now: 1_000_000 };
  const { tokenHandler, ttl, ...rest } = opts;
  const client = new InventoryClient({
    baseUrl: 'http://inventory.test',
    clientId: 'inv_ci_test',
    clientSecret: SECRET,
    tenantId: TENANT,
    retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    now: () => clock.now,
    sleep: async (ms) => {
      delays.push(ms);
      clock.now += ms;
    },
    random: () => 0.5,
    ...rest,
    transport: async (req) => {
      if (req.url.endsWith('/v1/oauth/token')) {
        token.push(req);
        if (tokenHandler) return tokenHandler(req, token.length);
        await new Promise((r) => setTimeout(r, 5));
        return json(200, { access_token: 'tok-' + token.length, token_type: 'Bearer', expires_in: ttl ?? 600, scope: '' });
      }
      api.push(req);
      return handler(req, api.length);
    },
  });
  return { client, api, token, delays, clock };
}

/** Transport không bao giờ trả lời cho tới khi signal hủy. */
export function hang(req: HttpRequest): Promise<HttpResponse> {
  return new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
}
