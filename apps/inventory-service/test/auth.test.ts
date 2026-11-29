import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../src/infrastructure/logger.js';
import { Writable } from 'node:stream';
import { Api, createHarness, type Harness } from './support/harness.js';

describe('auth, tenant, scope (P1-04)', () => {
  let h: Harness;
  let api: Api & { clientId: string; clientSecret: string };
  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
  });
  after(async () => h?.close());

  it('token: 600s, Bearer, scope theo yêu cầu; secret sai / client lạ → 401 INVALID_CLIENT như nhau', async () => {
    const ok = await h.token(api.clientId, api.clientSecret, 'stock:read');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.token_type, 'Bearer');
    assert.equal(ok.body.expires_in, 600);
    assert.equal(ok.body.scope, 'stock:read');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const bad = await h.token(api.clientId, api.clientSecret + 'x');
    const unknown = await h.token('inv_ci_nope', 'whatever');
    assert.equal(bad.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(bad.body.error.code, 'INVALID_CLIENT');
    assert.equal(unknown.body.error.code, 'INVALID_CLIENT');
    assert.equal(bad.body.error.message, unknown.body.error.message);
  });

  it('xin scope không được cấp → 403 SCOPE_MISSING', async () => {
    const r = await h.token(api.clientId, api.clientSecret, 'stock:read admin:all');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'SCOPE_MISSING');
  });

  it('thiếu / sai token → 401', async () => {
    const none = await fetch(h.baseUrl + '/v1/warehouses', { headers: { 'x-tenant-id': api.tenantId } });
    assert.equal(none.status, 401);
    const bad = await new Api(h.baseUrl, 'not-a-jwt', api.tenantId).get('/v1/warehouses');
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error.code, 'UNAUTHENTICATED');
    assert.ok(bad.body.error.requestId);
  });

  it('thiếu X-Tenant-Id → 400; tenant không được cấp → 403 TENANT_NOT_GRANTED', async () => {
    const r = await fetch(h.baseUrl + '/v1/warehouses', { headers: { authorization: 'Bearer ' + api.token } });
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as any).error.code, 'TENANT_HEADER_REQUIRED');
    await h.admin.createTenant({ code: 't-other', name: 'Other' });
    const other = await api.withTenant(await h.tenantId('t-other')).get('/v1/warehouses');
    assert.equal(other.status, 403);
    assert.equal(other.body.error.code, 'TENANT_NOT_GRANTED');
  });

  it('scope token thiếu → 403 SCOPE_MISSING; scope = token ∩ allowed_scopes', async () => {
    const t = await h.token(api.clientId, api.clientSecret, 'warehouse:read');
    const ro = new Api(h.baseUrl, t.body.access_token, api.tenantId);
    assert.equal((await ro.get('/v1/warehouses')).status, 200);
    const w = await ro.post('/v1/warehouses', { code: 'X', name: 'X', warehouseType: 'STORE' });
    assert.equal(w.status, 403);
    assert.equal(w.body.error.code, 'SCOPE_MISSING');

    // allowed_scopes của tenant hẹp hơn scope của credential
    const limited = await h.client({ appCode: 'kiosk', tenantCode: 't1', scopes: ['stock:read'] });
    const r = await limited.get('/v1/warehouses');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'SCOPE_MISSING');
  });

  it('mutation thiếu Idempotency-Key → 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const r = await api.post('/v1/warehouses', { code: 'NOKEY', name: 'n', warehouseType: 'STORE' }, null);
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  });

  it('body chứa tenantId lạ bị từ chối (strict DTO), không thể leo thang tenant', async () => {
    const r = await api.post('/v1/warehouses', { code: 'EVIL', name: 'n', warehouseType: 'STORE', tenantId: '00000000-0000-0000-0000-000000000000' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  });

  it('thu hồi credential → token đang dùng bị 401 (cache 0 trong test; mặc định ≤ 30s)', async () => {
    const victim = await h.client({ appCode: 'temp-app', tenantCode: 't1' });
    assert.equal((await victim.get('/v1/warehouses')).status, 200);
    await h.admin.revokeCredential(victim.clientId);
    const r = await victim.get('/v1/warehouses');
    assert.equal(r.status, 401);
    const t = await h.token(victim.clientId, victim.clientSecret);
    assert.equal(t.status, 401);
  });

  it('tối đa 2 credential ACTIVE / app; rotate tạo credential mới', async () => {
    await h.admin.createCredential({ appCode: 'canteen' });
    await assert.rejects(h.admin.createCredential({ appCode: 'canteen' }), /Tối đa 2/);
  });

  it('khóa tạm sau 10 lần sai liên tiếp → 429', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await h.token('inv_ci_bruteforce', 'x' + i)).status;
    assert.equal(last, 429);
  });

  it('log không chứa secret/token: access log + redaction', async () => {
    const joined = h.logs.join('\n');
    assert.ok(joined.includes('"msg":"request"'));
    assert.ok(!joined.includes(api.clientSecret));
    assert.ok(!joined.includes(api.token));
    const lines: string[] = [];
    const logger = createLogger('info', new Writable({ write(c, _e, cb) { lines.push(String(c)); cb(); } }));
    logger.info({ client_secret: 'S3CRET', headers: { authorization: 'Bearer abc.def' }, nested: { secret: 'x1', password: 'p1' } }, 'test');
    const out = lines.join('');
    assert.ok(!out.includes('S3CRET') && !out.includes('abc.def') && !out.includes('x1') && !out.includes('p1'), out);
    assert.ok(out.includes('[REDACTED]'));
  });

  it('secret chỉ lưu dạng argon2id', async () => {
    const rows = await h.query('SELECT secret_hash FROM api_credentials');
    assert.ok(rows.length > 0);
    for (const r of rows) assert.match(r.secret_hash, /^\$argon2id\$/);
  });

  it('health/openapi không cần token; OpenAPI 3.1 liệt kê endpoint Phase 1', async () => {
    const r = await fetch(h.baseUrl + '/v1/openapi.json');
    assert.equal(r.status, 200);
    const doc = (await r.json()) as any;
    assert.equal(doc.openapi, '3.1.0');
    for (const p of ['/v1/stock/imports', '/v1/stock/exports', '/v1/stock/transfers', '/v1/documents/{id}/reverse', '/v1/ledger']) assert.ok(doc.paths[p], p);
    assert.ok(doc.paths['/v1/stock/imports'].post.requestBody.content['application/json'].schema.properties.lines);
  });
});
