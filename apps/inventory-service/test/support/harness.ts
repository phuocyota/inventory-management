import 'reflect-metadata';
import EmbeddedPostgres from 'embedded-postgres';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import pg from 'pg';
import { SCOPES } from '@inventory-platform/contracts';
import { AdminService } from '../../src/application/admin.service.js';
import { createApp, type CreatedApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/infrastructure/logger.js';
import { runMigrations } from '../../src/migrate.js';
import { FaultInjector } from '../../src/shared/faults.js';

export interface TestDatabase {
  url: string;
  stop(): Promise<void>;
}

/**
 * PostgreSQL 16 thật cho test. TEST_DATABASE_URL (vd từ docker compose) → dùng server có sẵn và tạo database tạm;
 * không có → chạy embedded-postgres (binary PG16) trong thư mục tạm.
 */
export async function startDatabase(name = 'inv_' + Math.random().toString(36).slice(2, 10)): Promise<TestDatabase> {
  const external = process.env.TEST_DATABASE_URL;
  if (external) {
    const admin = new pg.Client({ connectionString: external });
    await admin.connect();
    await admin.query('CREATE DATABASE ' + name);
    await admin.end();
    const u = new URL(external);
    u.pathname = '/' + name;
    return {
      url: u.toString(),
      async stop() {
        const c = new pg.Client({ connectionString: external });
        await c.connect();
        await c.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
        await c.end();
      },
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'inv-pg-'));
  const port = 20000 + Math.floor(Math.random() * 30000);
  const server = new EmbeddedPostgres({
    databaseDir: path.join(dir, 'data'),
    user: 'postgres',
    password: 'postgres',
    port,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'max_connections=200', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    onLog: () => undefined,
    onError: () => undefined,
  });
  await server.initialise();
  await server.start();
  await server.createDatabase(name);
  const url = 'postgres://postgres:postgres@127.0.0.1:' + port + '/' + name;
  return {
    url,
    async stop() {
      await waitForIdle(url);
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** pg Pool.end() trả về trước khi socket đóng hẳn: đợi server không còn kết nối khác rồi mới dừng. */
async function waitForIdle(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    for (let i = 0; i < 100; i++) {
      const r = await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
      if (r.rows[0].n === 0) return;
      await new Promise((res) => setTimeout(res, 20));
    }
  } finally {
    await c.end();
  }
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export class Api {
  constructor(
    readonly baseUrl: string,
    readonly token: string,
    readonly tenantId: string,
  ) {}

  withTenant(tenantId: string): Api {
    return new Api(this.baseUrl, this.token, tenantId);
  }

  async req<T = any>(method: string, p: string, opts: { body?: unknown; key?: string | null; headers?: Record<string, string> } = {}): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { authorization: 'Bearer ' + this.token, 'x-tenant-id': this.tenantId, ...(opts.headers ?? {}) };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const mutation = method !== 'GET' && !p.endsWith('/availability');
    if (mutation && opts.key !== null) headers['idempotency-key'] = opts.key ?? 'k-' + Math.random().toString(36).slice(2) + Date.now();
    const res = await fetch(this.baseUrl + p, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  get<T = any>(p: string) {
    return this.req<T>('GET', p);
  }
  post<T = any>(p: string, body?: unknown, key?: string | null) {
    return this.req<T>('POST', p, { body, key });
  }
  patch<T = any>(p: string, body?: unknown) {
    return this.req<T>('PATCH', p, { body });
  }
}

export interface Harness {
  baseUrl: string;
  dbUrl: string;
  created: CreatedApp;
  admin: AdminService;
  faults: FaultInjector;
  logs: string[];
  /** Tạo app + grant tenant + credential, trả về client đã có token. */
  client(opts: { appCode: string; tenantCode: string; scopes?: string[]; tokenScopes?: string[]; allWarehouses?: boolean; createApp?: boolean }): Promise<Api & { clientId: string; clientSecret: string }>;
  token(clientId: string, clientSecret: string, scope?: string): Promise<ApiResponse>;
  tenantId(code: string): Promise<string>;
  query<T = any>(text: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

export async function createHarness(env: Record<string, string> = {}): Promise<Harness> {
  const database = await startDatabase();
  await runMigrations(database.url);
  const config = loadConfig({
    DATABASE_URL: database.url,
    INVENTORY_JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
    AUTH_CACHE_TTL_MS: '0',
    DB_POOL_MAX: '40',
    LOCK_TIMEOUT_MS: '15000',
    LOG_LEVEL: 'info',
    // test chức năng bắn nhiều request: tắt rate limit, rate-limit.test.ts bật lại
    RATE_LIMIT_ENABLED: 'false',
    ...env,
  });
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    },
  });
  const faults = new FaultInjector();
  const created = await createApp(config, { faults, logger: createLogger('info', sink) });
  await created.app.listen(0, '127.0.0.1');
  const port = (created.app.getHttpServer().address() as AddressInfo).port;
  const baseUrl = 'http://127.0.0.1:' + port;
  const admin = new AdminService(created.db, 'test');
  const raw = new pg.Pool({ connectionString: database.url, max: 3 });
  raw.on('error', () => undefined);

  const tenantId = async (code: string) => (await raw.query('SELECT id FROM tenants WHERE code = $1', [code])).rows[0].id as string;
  const token = async (clientId: string, clientSecret: string, scope?: string): Promise<ApiResponse> => {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
    if (scope) form.set('scope', scope);
    const res = await fetch(baseUrl + '/v1/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };

  return {
    baseUrl,
    dbUrl: database.url,
    created,
    admin,
    faults,
    logs,
    tenantId,
    token,
    query: async (text, params) => (await raw.query(text, params as unknown[])).rows,
    async client(opts) {
      const exists = await raw.query('SELECT 1 FROM tenants WHERE code = $1', [opts.tenantCode]);
      if (!exists.rowCount) await admin.createTenant({ code: opts.tenantCode, name: 'Tenant ' + opts.tenantCode });
      if (opts.createApp !== false) {
        const app = await raw.query('SELECT 1 FROM applications WHERE code = $1', [opts.appCode]);
        if (!app.rowCount) await admin.createApplication({ code: opts.appCode, name: 'App ' + opts.appCode });
      }
      await admin.grantTenant({ appCode: opts.appCode, tenantCode: opts.tenantCode, scopes: opts.scopes ?? [...SCOPES], allWarehouses: opts.allWarehouses });
      const cred = await admin.createCredential({ appCode: opts.appCode });
      const t = await token(cred.clientId, cred.clientSecret, opts.tokenScopes?.join(' '));
      if (t.status !== 200) throw new Error('token failed: ' + JSON.stringify(t.body));
      const api = new Api(baseUrl, t.body.access_token, await tenantId(opts.tenantCode));
      return Object.assign(api, { clientId: cred.clientId, clientSecret: cred.clientSecret });
    },
    async close() {
      await raw.end();
      await created.close();
      await database.stop();
    },
  };
}
