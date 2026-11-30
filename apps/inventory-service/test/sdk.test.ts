import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import {
  InventoryAuthError,
  InventoryClient,
  InventoryNotFoundError,
  InventoryRateLimitError,
  InventoryValidationError,
  fetchTransport,
  type Transport,
} from '@inventory-platform/server-sdk';
import { createHarness, type Harness } from './support/harness.js';

const JWT_SECRET = 'test-secret-test-secret-test-secret-0123456789';

/** P3-01: SDK core chạy với service thật (token form-urlencoded, header, idempotency replay, map lỗi, TOKEN_EXPIRED, 429). */
describe('server SDK core ↔ service thật (P3-01)', () => {
  let h: Harness;
  let tenantId: string;
  let cred: { clientId: string; clientSecret: string };
  before(async () => {
    h = await createHarness({ RATE_LIMIT_ENABLED: 'true' });
    await h.admin.createApplication({ code: 'sdk', name: 'SDK', rateLimitPerMinute: 10000 });
    const api = await h.client({ appCode: 'sdk', tenantCode: 'sdk-t1' });
    tenantId = api.tenantId;
    cred = { clientId: api.clientId, clientSecret: api.clientSecret };
  });
  after(async () => h?.close());

  const client = (extra: Partial<ConstructorParameters<typeof InventoryClient>[0]> = {}) =>
    new InventoryClient({ baseUrl: h.baseUrl, ...cred, tenantId, retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 50 }, ...extra });

  it('lấy token một lần cho nhiều request đồng thời; mutation tự sinh key, replay cùng key trả Idempotent-Replayed', async () => {
    const inv = client();
    const body = { code: 'W-SDK', name: 'Kho SDK', warehouseType: 'CENTRAL' };
    const first = await inv.requestWithMeta<{ id: string; code: string }>({ method: 'POST', path: '/warehouses', body, options: { idempotencyKey: 'sdk-w1', actorId: 'u-1', requestId: 'sdk-req-1' } });
    assert.equal(first.meta.status, 201);
    assert.equal(first.meta.replayed, false);
    assert.equal(first.meta.requestId, 'sdk-req-1');
    assert.equal(first.meta.rateLimit?.limit, 10000);
    const again = await inv.requestWithMeta<{ id: string }>({ method: 'POST', path: '/warehouses', body, options: { idempotencyKey: 'sdk-w1' } });
    assert.equal(again.meta.replayed, true);
    assert.equal(again.data.id, first.data.id);

    const got = await Promise.all(Array.from({ length: 8 }, () => inv.request<{ id: string }>({ method: 'GET', path: '/warehouses/' + first.data.id })));
    assert.ok(got.every((w) => w.id === first.data.id));
    assert.equal(inv.tokenManager.fetchCount, 1);

    const audit = await h.query('SELECT actor, request_id, user_agent FROM audit_logs WHERE resource_id = $1 ORDER BY seq LIMIT 1', [first.data.id]);
    assert.equal(audit[0]?.actor, 'u-1');
    assert.equal(audit[0]?.request_id, 'sdk-req-1');

    const list: string[] = [];
    for await (const w of inv.paginate<{ code: string }>({ path: '/warehouses', query: { limit: 1 } })) list.push(w.code);
    assert.deepEqual(list, ['W-SDK']);
  });

  it('map lỗi thật: 400 VALIDATION_FAILED, 404 NOT_FOUND, 403 SCOPE_MISSING, 401 INVALID_CLIENT, 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const inv = client();
    const v = await inv.request({ method: 'POST', path: '/warehouses', body: { code: '' } }).catch((e: unknown) => e);
    assert.ok(v instanceof InventoryValidationError);
    assert.equal(v.code, 'VALIDATION_FAILED');
    assert.ok(v.requestId);

    const n = await inv.request({ method: 'GET', path: '/warehouses/0190a000-0000-7000-8000-00000000dead' }).catch((e: unknown) => e);
    assert.ok(n instanceof InventoryNotFoundError);

    const reused = await inv.request({ method: 'POST', path: '/warehouses', body: { code: 'W-OTHER', name: 'x', warehouseType: 'CENTRAL' }, options: { idempotencyKey: 'sdk-w1' } }).catch((e: unknown) => e);
    assert.equal((reused as { code: string }).code, 'IDEMPOTENCY_KEY_REUSED');

    const readOnly = client({ scopes: ['warehouse:read'] });
    const s = await readOnly.request({ method: 'POST', path: '/warehouses', body: { code: 'W-RO', name: 'x', warehouseType: 'CENTRAL' } }).catch((e: unknown) => e);
    assert.ok(s instanceof InventoryAuthError);
    assert.equal(s.code, 'SCOPE_MISSING');

    const bad = client({ clientSecret: 'wrong-secret-value' });
    const e = await bad.request({ method: 'GET', path: '/warehouses' }).catch((x: unknown) => x);
    assert.ok(e instanceof InventoryAuthError);
    assert.equal(e.code, 'INVALID_CLIENT');
    assert.ok(!JSON.stringify(e).includes('wrong-secret-value'));
  });

  it('401 TOKEN_EXPIRED từ server → SDK lấy token mới và gửi lại một lần', async () => {
    const [row] = await h.query('SELECT id, application_id FROM api_credentials WHERE client_id = $1', [cred.clientId]);
    const now = Math.floor(Date.now() / 1000);
    const expired = await new SignJWT({ cid: row.id, scp: ['warehouse:read'] })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(row.application_id)
      .setIssuer('inventory-platform')
      .setAudience('inventory-api')
      .setIssuedAt(now - 1200)
      .setExpirationTime(now - 600)
      .sign(new TextEncoder().encode(JWT_SECRET));
    const auths: string[] = [];
    let swapped = false;
    const transport: Transport = (req) => {
      if (!req.url.endsWith('/oauth/token')) {
        if (!swapped) {
          swapped = true;
          req = { ...req, headers: { ...req.headers, authorization: 'Bearer ' + expired } };
        }
        auths.push(req.headers.authorization);
      }
      return fetchTransport(req);
    };
    const inv = client({ transport });
    const r = await inv.request<{ data: unknown[] }>({ method: 'GET', path: '/warehouses' });
    assert.ok(Array.isArray(r.data));
    assert.equal(auths.length, 2);
    assert.notEqual(auths[0], auths[1]);
    assert.equal(inv.tokenManager.fetchCount, 2);
  });

  it('429 thật: Retry-After lớn hơn ngân sách thời gian → InventoryRateLimitError có retryAfterMs, không chờ', async () => {
    await h.admin.createApplication({ code: 'sdk-slow', name: 'Slow', rateLimitPerMinute: 2 });
    const slow = await h.client({ appCode: 'sdk-slow', tenantCode: 'sdk-t1' });
    const inv = new InventoryClient({ baseUrl: h.baseUrl, clientId: slow.clientId, clientSecret: slow.clientSecret, tenantId, timeoutMs: 1000 });
    await inv.request({ method: 'GET', path: '/warehouses' });
    await inv.request({ method: 'GET', path: '/warehouses' });
    const t0 = Date.now();
    const e = await inv.request({ method: 'GET', path: '/warehouses' }).catch((x: unknown) => x);
    assert.ok(e instanceof InventoryRateLimitError, String(e));
    assert.equal(e.code, 'RATE_LIMITED');
    assert.ok(e.retryAfterMs !== undefined && e.retryAfterMs >= 1000, String(e.retryAfterMs));
    assert.ok(Date.now() - t0 < 1000);
  });
});
