import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { InventoryAuthError, InventoryClient } from '../src/index.js';
import { apiError, harness, json, SECRET } from './support.js';

const ok = () => json(200, { ok: true });

test('single-flight: 20 request đồng thời chỉ gọi token endpoint một lần, cùng token', async () => {
  const h = harness(ok);
  await Promise.all(Array.from({ length: 20 }, () => h.client.request({ method: 'GET', path: '/warehouses' })));
  assert.equal(h.token.length, 1);
  assert.equal(h.api.length, 20);
  assert.ok(h.api.every((r) => r.headers.authorization === 'Bearer tok-1'));
  const form = new URLSearchParams(h.token[0].body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('client_id'), 'inv_ci_test');
  assert.equal(form.get('client_secret'), SECRET);
  assert.equal(h.token[0].headers['content-type'], 'application/x-www-form-urlencoded');
});

test('scope gửi kèm khi cấu hình; withTenant dùng chung token cache', async () => {
  const h = harness(ok, { scopes: ['stock:read', 'stock:write'] });
  const other = h.client.withTenant('0190a000-0000-7000-8000-000000000002');
  await Promise.all([h.client.request({ method: 'GET', path: '/a' }), other.request({ method: 'GET', path: '/b' })]);
  assert.equal(new URLSearchParams(h.token[0].body).get('scope'), 'stock:read stock:write');
  assert.equal(h.token.length, 1);
  assert.deepEqual(h.api.map((r) => r.headers['x-tenant-id']).sort(), ['0190a000-0000-7000-8000-000000000001', '0190a000-0000-7000-8000-000000000002']);
});

test('làm mới khi còn < 60s; còn ≥ 60s thì dùng cache; TTL ngắn làm mới ở nửa TTL', async () => {
  const h = harness(ok);
  await h.client.request({ method: 'GET', path: '/x' });
  h.clock.now += 539_000; // còn 61s
  await h.client.request({ method: 'GET', path: '/x' });
  assert.equal(h.token.length, 1);
  h.clock.now += 2_000; // còn 59s
  await h.client.request({ method: 'GET', path: '/x' });
  assert.equal(h.token.length, 2);
  assert.equal(h.api[2].headers.authorization, 'Bearer tok-2');

  const s = harness(ok, { ttl: 60 });
  await s.client.request({ method: 'GET', path: '/x' });
  s.clock.now += 29_000;
  await s.client.request({ method: 'GET', path: '/x' });
  assert.equal(s.token.length, 1);
  s.clock.now += 2_000;
  await s.client.request({ method: 'GET', path: '/x' });
  assert.equal(s.token.length, 2);
});

test('401 TOKEN_EXPIRED → lấy token mới và gửi lại đúng một lần (không tính vào maxAttempts)', async () => {
  const h = harness((req, n) => (n === 1 ? apiError(401, 'TOKEN_EXPIRED') : ok()), { retry: { maxAttempts: 1 } });
  assert.deepEqual(await h.client.request({ method: 'POST', path: '/stock/exports', body: { a: 1 } }), { ok: true });
  assert.equal(h.token.length, 2);
  assert.deepEqual(h.api.map((r) => r.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  assert.equal(h.api[0].headers['idempotency-key'], h.api[1].headers['idempotency-key']);
  assert.deepEqual(h.delays, []);

  const again = harness(() => apiError(401, 'TOKEN_EXPIRED'));
  const e = await again.client.request({ method: 'GET', path: '/x' }).catch((x: unknown) => x);
  assert.ok(e instanceof InventoryAuthError);
  assert.equal(e.code, 'TOKEN_EXPIRED');
  assert.equal(again.api.length, 2);
});

test('TOKEN_EXPIRED đồng thời: nhiều request cùng hết hạn chỉ làm mới một lần', async () => {
  const h = harness((req) => (req.headers.authorization === 'Bearer tok-1' ? apiError(401, 'TOKEN_EXPIRED') : ok()));
  await Promise.all(Array.from({ length: 10 }, () => h.client.request({ method: 'GET', path: '/x' })));
  assert.equal(h.token.length, 2);
  assert.equal(h.api.length, 20);
});

test('UNAUTHENTICATED/INVALID_CLIENT không retry; secret không lộ trong lỗi, toJSON, inspect', async () => {
  const h = harness(ok, { tokenHandler: () => apiError(401, 'INVALID_CLIENT') });
  const e = await h.client.request({ method: 'GET', path: '/x' }).catch((x: unknown) => x);
  assert.ok(e instanceof InventoryAuthError);
  assert.equal(e.code, 'INVALID_CLIENT');
  assert.equal(h.token.length, 1);
  assert.equal(h.api.length, 0);
  for (const s of [String(e), JSON.stringify(e), inspect(e, { depth: 10 }), JSON.stringify(h.client), inspect(h.client, { depth: 10, showHidden: true }), JSON.stringify(h.client.tokenManager), inspect(h.client.tokenManager, { depth: 10, showHidden: true })]) {
    assert.ok(!s.includes(SECRET), 'lộ secret: ' + s);
  }

  const u = harness(() => apiError(401, 'UNAUTHENTICATED'));
  await assert.rejects(u.client.request({ method: 'GET', path: '/x' }), { code: 'UNAUTHENTICATED' });
  assert.equal(u.api.length, 1);
});

test('token endpoint 503 được retry; lỗi token lan tới mọi request đang chờ rồi lần sau thử lại', async () => {
  let fail = true;
  const h = harness(ok, { tokenHandler: (req, n) => (n === 1 ? apiError(503, 'SERVICE_UNAVAILABLE') : fail ? apiError(400, 'VALIDATION_FAILED') : json(200, { access_token: 'good', expires_in: 600 })) });
  const rs = await Promise.allSettled([h.client.request({ method: 'GET', path: '/x' }), h.client.request({ method: 'GET', path: '/y' })]);
  assert.ok(rs.every((r) => r.status === 'rejected'));
  assert.equal(h.token.length, 2); // 503 rồi 400, chung một lượt single-flight
  fail = false;
  await h.client.request({ method: 'GET', path: '/x' });
  assert.equal(h.api.at(-1)?.headers.authorization, 'Bearer good');
});

test('options không hợp lệ bị từ chối sớm', () => {
  const base = { clientId: 'c', clientSecret: 's' };
  assert.throws(() => new InventoryClient({ ...base, baseUrl: 'http://x/v1' }), /\/v1/);
  assert.throws(() => new InventoryClient({ ...base, baseUrl: 'ftp://x' }), /http/);
  assert.throws(() => new InventoryClient({ ...base, baseUrl: 'http://u:p@x' }), /đăng nhập/);
  assert.throws(() => new InventoryClient({ baseUrl: 'http://x', clientId: 'c', clientSecret: '' }), /clientSecret/);
  assert.throws(() => new InventoryClient({ ...base, baseUrl: 'http://x', retry: { maxAttempts: 0 } }), /maxAttempts/);
  assert.equal(new InventoryClient({ ...base, baseUrl: 'http://x/inv/' }).baseUrl, 'http://x/inv');
});
