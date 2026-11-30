import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_STATUS } from '@inventory-platform/contracts';
import {
  InsufficientStockError,
  InventoryAuthError,
  InventoryBusinessRuleError,
  InventoryConflictError,
  InventoryError,
  InventoryNotFoundError,
  InventoryRateLimitError,
  InventoryUnavailableError,
  InventoryValidationError,
  parseRetryAfter,
  pathOf,
  qty,
  SDK_VERSION,
  type HttpResponse,
} from '../src/index.js';
import { apiError, harness, json, TENANT } from './support.js';

const ok = () => json(200, { ok: true });

test('header chuẩn: Accept, User-Agent, X-Request-Id, X-Tenant-Id, X-Actor-Id, Content-Type; URL thêm /v1 + query', async () => {
  const h = harness(ok, { userAgent: 'canteen/2.3' });
  await h.client.request({ method: 'GET', path: '/stock/balances', query: { warehouseId: 'w 1', limit: 50, includeZero: true, cursor: undefined, itemId: null } });
  const r = h.api[0];
  assert.equal(r.url, 'http://inventory.test/v1/stock/balances?warehouseId=w+1&limit=50&includeZero=true');
  assert.equal(r.headers.accept, 'application/json');
  assert.equal(r.headers['user-agent'], 'inventory-server-sdk/' + SDK_VERSION + ' canteen/2.3');
  assert.equal(r.headers['x-tenant-id'], TENANT);
  assert.match(r.headers['x-request-id'], /^[0-9a-f-]{36}$/);
  assert.equal(r.headers['idempotency-key'], undefined, 'GET không gửi Idempotency-Key');
  assert.equal(r.body, undefined);

  await h.client.request({ method: 'POST', path: '/stock/exports', body: { qty: '1' }, options: { requestId: 'req-1', actorId: 'user-9', tenantId: 'other-tenant', idempotencyKey: 'order-1-export' } });
  const p = h.api[1];
  assert.equal(p.headers['x-request-id'], 'req-1');
  assert.equal(p.headers['x-actor-id'], 'user-9');
  assert.equal(p.headers['x-tenant-id'], 'other-tenant');
  assert.equal(p.headers['idempotency-key'], 'order-1-export');
  assert.equal(p.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(p.body, '{"qty":"1"}');
});

test('mutation không truyền key: mỗi lời gọi một UUID mới, giữ nguyên qua retry', async () => {
  const h = harness((req, n) => (n === 1 ? apiError(503, 'LOCK_TIMEOUT') : ok()));
  await h.client.request({ method: 'POST', path: '/x', body: {} });
  await h.client.request({ method: 'POST', path: '/x', body: {} });
  const keys = h.api.map((r) => r.headers['idempotency-key']);
  assert.equal(keys.length, 3);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
  assert.match(keys[2], /^[0-9a-f]{8}-[0-9a-f]{4}-4/);
});

test('thiếu tenant → TypeError trước khi gửi', async () => {
  const h = harness(ok, { tenantId: undefined });
  await assert.rejects(h.client.request({ method: 'GET', path: '/x' }), TypeError);
  assert.equal(h.api.length + h.token.length, 0);
  await h.client.withTenant(TENANT).request({ method: 'GET', path: '/x' });
  assert.equal(h.api.length, 1);
});

test('requestWithMeta: replayed, requestId server, rate limit, idempotencyKey', async () => {
  const h = harness(() => json(201, { id: 1 }, { 'idempotent-replayed': 'true', 'x-request-id': 'srv-1', 'x-ratelimit-limit': '600', 'x-ratelimit-remaining': '599', 'x-ratelimit-reset': '1' }));
  const r = await h.client.requestWithMeta<{ id: number }>({ method: 'POST', path: '/x', body: {}, options: { idempotencyKey: 'k1' } });
  assert.deepEqual(r.data, { id: 1 });
  assert.deepEqual(r.meta, { status: 201, requestId: 'srv-1', replayed: true, idempotencyKey: 'k1', rateLimit: { limit: 600, remaining: 599, resetSeconds: 1 } });
});

test('mọi mã lỗi trong contracts map đúng lớp theo HTTP status', async () => {
  const byStatus: Record<number, new (...a: never[]) => InventoryError> = {
    400: InventoryValidationError,
    401: InventoryAuthError,
    403: InventoryAuthError,
    404: InventoryNotFoundError,
    409: InventoryConflictError,
    422: InventoryBusinessRuleError,
    429: InventoryRateLimitError,
    500: InventoryUnavailableError,
    503: InventoryUnavailableError,
  };
  // TOKEN_EXPIRED làm SDK lấy token mới và gửi lại (token.test.ts)
  const entries = Object.entries(ERROR_STATUS).filter(([code]) => code !== 'TOKEN_EXPIRED');
  let i = 0;
  const h = harness(() => {
    const [code, status] = entries[i++];
    return apiError(status, code, { requestId: 'rid-' + code, details: { k: code } });
  }, { retry: { maxAttempts: 1 } });
  for (const [code, status] of entries) {
    const e = await h.client.request({ method: 'POST', path: '/x', body: {}, options: { idempotencyKey: 'k' } }).catch((x: unknown) => x);
    const cls = byStatus[status];
    assert.ok(cls, 'chưa có lớp cho status ' + status);
    assert.ok(e instanceof cls, code + ' → ' + (e as Error).name);
    assert.ok(e instanceof InventoryError);
    assert.equal((e as InventoryError).code, code);
    assert.equal((e as InventoryError).status, status);
    assert.equal((e as InventoryError).requestId, 'rid-' + code);
    assert.deepEqual((e as InventoryError).details, { k: code });
    assert.equal((e as InventoryError).retryable, [429, 502, 503, 504].includes(status), code);
  }
});

test('INSUFFICIENT_STOCK → InsufficientStockError.lines; body lạ suy mã theo status; requestId dự phòng', async () => {
  const lines = [{ lineNo: 1, itemId: 'i', warehouseId: 'w', batchId: null, requested: '5', available: '2' }];
  const h = harness((req, n) =>
    n === 1 ? apiError(409, 'INSUFFICIENT_STOCK', { details: { lines } }) : { status: 404, headers: { 'x-request-id': 'srv-404' }, body: 'Not Found' },
  );
  const e = await h.client.request({ method: 'POST', path: '/stock/exports', body: {} }).catch((x: unknown) => x);
  assert.ok(e instanceof InsufficientStockError);
  assert.ok(e instanceof InventoryConflictError);
  assert.deepEqual(e.lines, lines);
  assert.equal(e.name, 'InsufficientStockError');
  const n = await h.client.request({ method: 'GET', path: '/x', options: { requestId: 'mine' } }).catch((x: unknown) => x);
  assert.ok(n instanceof InventoryNotFoundError);
  assert.equal(n.code, 'NOT_FOUND');
  assert.equal(n.requestId, 'srv-404');
  assert.deepEqual(JSON.parse(JSON.stringify(n)), { name: 'InventoryNotFoundError', code: 'NOT_FOUND', status: 404, message: 'HTTP 404', requestId: 'srv-404', retryable: false });
});

test('response 2xx không phải JSON hoặc 3xx → INVALID_RESPONSE, không retry', async () => {
  const h = harness((req, n): HttpResponse => (n === 1 ? { status: 200, headers: {}, body: '<html>' } : { status: 302, headers: { location: 'http://evil' }, body: '' }));
  await assert.rejects(h.client.request({ method: 'GET', path: '/x' }), { code: 'INVALID_RESPONSE' });
  await assert.rejects(h.client.request({ method: 'GET', path: '/x' }), { code: 'INVALID_RESPONSE' });
  assert.equal(h.api.length, 2);
  const e = harness(() => ({ status: 204, headers: {}, body: '' }));
  assert.equal(await e.client.request({ method: 'DELETE', path: '/x' }), undefined);
});

test('paginate đi theo nextCursor', async () => {
  const pages: Record<string, unknown> = {
    '': { data: [1, 2], page: { nextCursor: 'c2', hasMore: true } },
    c2: { data: [3], page: { nextCursor: 'c3', hasMore: true } },
    c3: { data: [4], page: { nextCursor: null, hasMore: false } },
  };
  const h = harness((req) => json(200, pages[new URL(req.url).searchParams.get('cursor') ?? '']));
  const got: number[] = [];
  for await (const x of h.client.paginate<number>({ path: '/ledger', query: { warehouseId: 'w', limit: 2 } })) got.push(x);
  assert.deepEqual(got, [1, 2, 3, 4]);
  assert.equal(h.api.length, 3);
  assert.ok(h.api.every((r) => new URL(r.url).searchParams.get('warehouseId') === 'w'));
});

test('qty: chuỗi thập phân ≤ 6 chữ số; từ chối NaN, mũ, quá chính xác', () => {
  assert.equal(qty(1.5), '1.5');
  assert.equal(qty(10), '10');
  assert.equal(qty(-0), '0');
  assert.equal(qty(' 12.000001 '), '12.000001');
  assert.equal(qty(0.000001), '0.000001');
  assert.throws(() => qty(Number.NaN), RangeError);
  assert.throws(() => qty(Infinity), RangeError);
  assert.throws(() => qty(1e-7), RangeError);
  assert.throws(() => qty(1e21), RangeError);
  assert.throws(() => qty(0.1234567), RangeError);
  assert.throws(() => qty('1,5'), RangeError);
  assert.throws(() => qty('1.1234567'), RangeError);
});

test('pathOf encode tham số; parseRetryAfter', () => {
  assert.equal(pathOf`/items/${'a/b c'}/mappings/${'x?y'}`, '/items/a%2Fb%20c/mappings/x%3Fy');
  assert.equal(parseRetryAfter('3', 0), 3000);
  assert.equal(parseRetryAfter('0.5', 0), 500);
  assert.equal(parseRetryAfter(undefined, 0), undefined);
  assert.equal(parseRetryAfter('soon', 0), undefined);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000);
});
