import { randomUUID } from 'node:crypto';
import type { Scope } from '@inventory-platform/contracts';
import { TokenManager } from './auth/token-manager.js';
import { createError } from './errors.js';
import { defaultSleep, execute, type Runtime, type SdkLogger } from './http/executor.js';
import { normalizeRetry, type RetryOptions } from './http/retry.js';
import { fetchTransport, type Transport } from './http/transport.js';
import { API_PREFIX, SDK_VERSION } from './version.js';

export interface InventoryClientOptions {
  /** Gốc dịch vụ, KHÔNG gồm /v1 (SDK tự thêm prefix theo major version). */
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  /** Tenant mặc định; ghi đè theo call (opts.tenantId) hoặc withTenant(). */
  tenantId?: string;
  /** Scope xin khi lấy token; bỏ trống = mọi scope của credential. */
  scopes?: readonly (Scope | (string & {}))[];
  /** Timeout mỗi lần gửi (mặc định 10s). */
  timeoutMs?: number;
  retry?: Partial<RetryOptions>;
  transport?: Transport;
  logger?: SdkLogger;
  /** Thêm vào sau "inventory-server-sdk/<version>". */
  userAgent?: string;
  /** @internal test: đồng hồ, sleep, nguồn ngẫu nhiên cho jitter. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/** SDK_DESIGN §3: tùy chọn chung của mọi lời gọi. */
export interface RequestOptions {
  /** Mutation: nên truyền key nghiệp vụ (vd order-<id>-export); không truyền ⇒ SDK sinh UUID một lần cho lời gọi. */
  idempotencyKey?: string;
  tenantId?: string;
  requestId?: string;
  /** Id người dùng cuối (chỉ để audit). */
  actorId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Đường dẫn sau /v1, bắt đầu bằng "/". Id trong path phải đã encode (xem pathOf). */
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  options?: RequestOptions;
}

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  /** Số giây tới khi bucket đầy lại. */
  resetSeconds: number;
}

export interface ResponseMeta {
  status: number;
  requestId: string;
  /** Header Idempotent-Replayed: response được phát lại từ lần gọi trước cùng key. */
  replayed: boolean;
  idempotencyKey?: string;
  rateLimit?: RateLimitInfo;
}

export interface Page {
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ListResult<T> {
  data: T[];
  page: Page;
}

/** Ghép path an toàn: pathOf`/warehouses/${id}` encode từng giá trị. */
export function pathOf(strings: TemplateStringsArray, ...values: (string | number)[]): string {
  return strings.reduce((acc, s, i) => acc + s + (i < values.length ? encodeURIComponent(String(values[i])) : ''), '');
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** Trạng thái dùng chung giữa client gốc và các client withTenant(): config, runtime, token cache. */
class SharedState {
  constructor(
    readonly baseUrl: string,
    readonly clientId: string,
    readonly scopes: readonly string[] | undefined,
    readonly rt: Runtime,
    readonly tokens: TokenManager,
    readonly userAgent: string,
  ) {}
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('baseUrl không phải URL hợp lệ');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('baseUrl phải là http(s)');
  if (url.username || url.password) throw new TypeError('baseUrl không được chứa thông tin đăng nhập');
  if (url.search || url.hash) throw new TypeError('baseUrl không được chứa query/fragment');
  const s = url.toString().replace(/\/+$/, '');
  if (/\/v\d+$/.test(s)) throw new TypeError('baseUrl không gồm /v1: SDK tự thêm prefix version');
  return s;
}

function intHeader(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export class InventoryClient {
  readonly #shared: SharedState;
  readonly tenantId: string | undefined;

  constructor(options: InventoryClientOptions);
  /** @internal withTenant() */
  constructor(options: InventoryClientOptions | null, shared: SharedState, tenantId: string | undefined);
  constructor(options: InventoryClientOptions | null, shared?: SharedState, tenantId?: string) {
    if (shared instanceof SharedState) {
      this.#shared = shared;
      this.tenantId = tenantId;
      return;
    }
    if (!options) throw new TypeError('Thiếu options');
    const baseUrl = normalizeBaseUrl(options.baseUrl);
    if (!options.clientId) throw new TypeError('Thiếu clientId');
    if (!options.clientSecret) throw new TypeError('Thiếu clientSecret');
    const timeoutMs = options.timeoutMs ?? 10_000;
    if (!(timeoutMs > 0)) throw new TypeError('timeoutMs phải > 0');
    const rt: Runtime = {
      transport: options.transport ?? fetchTransport,
      retry: normalizeRetry(options.retry),
      timeoutMs,
      logger: options.logger,
      now: options.now ?? Date.now,
      sleep: options.sleep ?? defaultSleep,
      random: options.random ?? Math.random,
    };
    const userAgent = 'inventory-server-sdk/' + SDK_VERSION + (options.userAgent ? ' ' + options.userAgent : '');
    const scopes = options.scopes ? [...options.scopes] : undefined;
    const tokens = new TokenManager({ tokenUrl: baseUrl + API_PREFIX + '/oauth/token', clientId: options.clientId, clientSecret: options.clientSecret, scopes, userAgent }, rt);
    this.#shared = new SharedState(baseUrl, options.clientId, scopes, rt, tokens, userAgent);
    this.tenantId = options.tenantId;
  }

  get baseUrl(): string {
    return this.#shared.baseUrl;
  }

  /** Client nhẹ cho tenant khác, dùng chung token cache + transport. */
  withTenant(tenantId: string): InventoryClient {
    if (!tenantId) throw new TypeError('Thiếu tenantId');
    return new InventoryClient(null, this.#shared, tenantId);
  }

  /** @internal quan sát token cache (test). */
  get tokenManager(): TokenManager {
    return this.#shared.tokens;
  }

  async request<T>(spec: RequestSpec): Promise<T> {
    return (await this.requestWithMeta<T>(spec)).data;
  }

  async requestWithMeta<T>(spec: RequestSpec): Promise<{ data: T; meta: ResponseMeta }> {
    const { rt, tokens } = this.#shared;
    const o = spec.options ?? {};
    if (!spec.path.startsWith('/')) throw new TypeError('path phải bắt đầu bằng "/"');
    const tenantId = o.tenantId ?? this.tenantId;
    if (!tenantId) throw new TypeError('Thiếu tenantId: truyền ở InventoryClient({ tenantId }), withTenant() hoặc opts.tenantId');
    const requestId = o.requestId ?? randomUUID();
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.#shared.userAgent,
      'x-request-id': requestId,
      'x-tenant-id': tenantId,
    };
    if (o.actorId) headers['x-actor-id'] = o.actorId;
    let idempotencyKey: string | undefined;
    if (MUTATING.has(spec.method)) {
      idempotencyKey = o.idempotencyKey ?? randomUUID();
      headers['idempotency-key'] = idempotencyKey;
    }
    let body: string | undefined;
    if (spec.body !== undefined) {
      body = JSON.stringify(spec.body);
      headers['content-type'] = 'application/json; charset=utf-8';
    }
    const url = this.#shared.baseUrl + API_PREFIX + spec.path + queryString(spec.query);
    const label = spec.method + ' ' + API_PREFIX + spec.path;

    const res = await execute(
      rt,
      { method: spec.method, url, headers, body },
      {
        requestId,
        timeoutMs: o.timeoutMs ?? rt.timeoutMs,
        signal: o.signal,
        label,
        prepare: async () => ({ authorization: 'Bearer ' + (await tokens.getToken()) }),
        onTokenExpired: (sent) => tokens.invalidate(sent.authorization.slice('Bearer '.length)),
      },
    );
    let data: T;
    try {
      data = (res.body === '' ? undefined : JSON.parse(res.body)) as T;
    } catch (e) {
      throw createError({ code: 'INVALID_RESPONSE', message: 'Response không phải JSON', status: res.status, requestId, retryable: false, cause: e });
    }
    const limit = intHeader(res.headers['x-ratelimit-limit']);
    const meta: ResponseMeta = {
      status: res.status,
      requestId: res.headers['x-request-id'] ?? requestId,
      replayed: res.headers['idempotent-replayed'] === 'true',
      idempotencyKey,
      rateLimit:
        limit === undefined
          ? undefined
          : { limit, remaining: intHeader(res.headers['x-ratelimit-remaining']) ?? 0, resetSeconds: intHeader(res.headers['x-ratelimit-reset']) ?? 0 },
    };
    return { data, meta };
  }

  /** Đi theo page.nextCursor cho tới hết (SDK_DESIGN §7). Mỗi trang là một request riêng (có retry). */
  async *paginate<T>(spec: Omit<RequestSpec, 'method'> & { method?: 'GET' }): AsyncGenerator<T, void, undefined> {
    let cursor: string | undefined = typeof spec.query?.cursor === 'string' ? spec.query.cursor : undefined;
    for (;;) {
      const page: ListResult<T> = await this.request<ListResult<T>>({ ...spec, method: 'GET', query: { ...spec.query, cursor } });
      yield* page.data;
      if (!page.page?.hasMore || !page.page.nextCursor) return;
      cursor = page.page.nextCursor;
    }
  }

  toJSON() {
    return { baseUrl: this.#shared.baseUrl, clientId: this.#shared.clientId, tenantId: this.tenantId, scopes: this.#shared.scopes };
  }

  [INSPECT]() {
    return 'InventoryClient ' + JSON.stringify(this.toJSON());
  }
}

export function queryString(query: Record<string, QueryValue> | undefined): string {
  if (!query) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    p.append(k, String(v));
  }
  const s = p.toString();
  return s ? '?' + s : '';
}
