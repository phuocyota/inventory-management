import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backoffDelay, DEFAULT_RETRY, InventoryUnavailableError, type HttpResponse } from '../src/index.js';
import { apiError, hang, harness, json } from './support.js';

const ok = () => json(200, { ok: true });

/** Bảng retry (SDK_DESIGN §5): [mô tả, method, response lần đầu, có retry không]. */
const MATRIX: [string, 'GET' | 'POST' | 'PATCH' | 'DELETE', () => HttpResponse | Error, boolean][] = [
  ['GET 503', 'GET', () => apiError(503, 'SERVICE_UNAVAILABLE'), true],
  ['GET 503 LOCK_TIMEOUT', 'GET', () => apiError(503, 'LOCK_TIMEOUT'), true],
  ['GET 502 html từ proxy', 'GET', () => ({ status: 502, headers: { 'content-type': 'text/html' }, body: '<html>bad gateway</html>' }), true],
  ['GET 504', 'GET', () => ({ status: 504, headers: {}, body: '' }), true],
  ['GET 429', 'GET', () => apiError(429, 'RATE_LIMITED'), true],
  ['GET 408', 'GET', () => ({ status: 408, headers: {}, body: '' }), true],
  ['GET lỗi mạng', 'GET', () => new TypeError('fetch failed'), true],
  ['GET 500', 'GET', () => apiError(500, 'INTERNAL_ERROR'), false],
  ['GET 400', 'GET', () => apiError(400, 'VALIDATION_FAILED'), false],
  ['GET 403', 'GET', () => apiError(403, 'WAREHOUSE_ACCESS_DENIED'), false],
  ['GET 404', 'GET', () => apiError(404, 'NOT_FOUND'), false],
  ['POST 503', 'POST', () => apiError(503, 'SERVICE_UNAVAILABLE'), true],
  ['POST 429', 'POST', () => apiError(429, 'RATE_LIMITED'), true],
  ['POST lỗi mạng', 'POST', () => new TypeError('socket hang up'), true],
  ['PATCH 502', 'PATCH', () => ({ status: 502, headers: {}, body: '' }), true],
  ['DELETE 504', 'DELETE', () => ({ status: 504, headers: {}, body: '' }), true],
  ['POST 409 INSUFFICIENT_STOCK', 'POST', () => apiError(409, 'INSUFFICIENT_STOCK'), false],
  ['POST 409 IDEMPOTENCY_KEY_REUSED', 'POST', () => apiError(409, 'IDEMPOTENCY_KEY_REUSED'), false],
  ['POST 422', 'POST', () => apiError(422, 'BUSINESS_RULE_VIOLATION'), false],
  ['POST 400', 'POST', () => apiError(400, 'IDEMPOTENCY_KEY_REQUIRED'), false],
  ['POST 500', 'POST', () => apiError(500, 'INTERNAL_ERROR'), false],
];

for (const [name, method, first, retried] of MATRIX) {
  test('retry matrix: ' + name + (retried ? ' → retry' : ' → không retry'), async () => {
    const h = harness((req, n) => {
      if (n > 1) return ok();
      const r = first();
      if (r instanceof Error) throw r;
      return r;
    });
    const p = h.client.request({ method, path: '/r', body: method === 'GET' ? undefined : { x: 1 } });
    if (retried) {
      assert.deepEqual(await p, { ok: true });
      assert.equal(h.api.length, 2);
      if (method !== 'GET') {
        const keys = h.api.map((r) => r.headers['idempotency-key']);
        assert.ok(keys[0]);
        assert.equal(keys[0], keys[1], 'retry phải gửi lại cùng Idempotency-Key');
      }
      assert.equal(h.api[0].headers['x-request-id'], h.api[1].headers['x-request-id']);
    } else {
      await assert.rejects(p);
      assert.equal(h.api.length, 1);
    }
  });
}

test('hết maxAttempts → ném lỗi cuối; backoff full jitter tăng theo lũy thừa', async () => {
  const h = harness(() => apiError(503, 'SERVICE_UNAVAILABLE'), { retry: { maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 250 }, random: () => 1 });
  const e = await h.client.request({ method: 'GET', path: '/r' }).catch((x: unknown) => x);
  assert.ok(e instanceof InventoryUnavailableError);
  assert.equal(e.code, 'SERVICE_UNAVAILABLE');
  assert.equal(e.retryable, true);
  assert.equal(h.api.length, 4);
  assert.deepEqual(h.delays, [100, 200, 250]);
});

test('backoffDelay: full jitter trong [0, min(max, base·2^(n−1)))', () => {
  assert.equal(backoffDelay(1, DEFAULT_RETRY, () => 0), 0);
  assert.equal(backoffDelay(1, DEFAULT_RETRY, () => 0.999999), 199);
  assert.equal(backoffDelay(3, DEFAULT_RETRY, () => 0.5), 400);
  assert.equal(backoffDelay(10, DEFAULT_RETRY, () => 0.5), 1500);
});

test('Retry-After (giây hoặc HTTP-date) là sàn của độ trễ', async () => {
  const h = harness((req, n) => (n === 1 ? apiError(429, 'RATE_LIMITED', { headers: { 'retry-after': '2' } }) : ok()), { timeoutMs: 5000 });
  await h.client.request({ method: 'GET', path: '/r' });
  assert.deepEqual(h.delays, [2000]);

  const d = harness((req, n) => (n === 1 ? apiError(503, 'SERVICE_UNAVAILABLE', { headers: { 'retry-after': new Date(1_000_000 + 3000).toUTCString() } }) : ok()), { timeoutMs: 5000 });
  await d.client.request({ method: 'GET', path: '/r' });
  assert.equal(d.delays.length, 1);
  assert.ok(d.delays[0] >= 2000 && d.delays[0] <= 3000, String(d.delays[0]));
});

test('Retry-After vượt tổng thời gian còn lại → ném 429 ngay, kèm retryAfterMs', async () => {
  const h = harness(() => apiError(429, 'RATE_LIMITED', { headers: { 'retry-after': '60' } }), { timeoutMs: 1000 });
  const e = await h.client.request({ method: 'GET', path: '/r' }).catch((x: unknown) => x);
  assert.equal((e as { name: string }).name, 'InventoryRateLimitError');
  assert.equal((e as { retryAfterMs: number }).retryAfterMs, 60_000);
  assert.equal(h.api.length, 1);
  assert.deepEqual(h.delays, []);
});

test('timeout mỗi lần gửi → TIMEOUT retryable, gửi lại; transport treo vẫn bị cắt', async () => {
  const h = harness((req, n) => (n === 1 ? hang(req) : ok()), { timeoutMs: 30 });
  assert.deepEqual(await h.client.request({ method: 'POST', path: '/r', body: {} }), { ok: true });
  assert.equal(h.api.length, 2);
  assert.equal(h.api[0].headers['idempotency-key'], h.api[1].headers['idempotency-key']);

  const stubborn = harness(() => new Promise<HttpResponse>(() => undefined), { timeoutMs: 20, retry: { maxAttempts: 2 } });
  const e = await stubborn.client.request({ method: 'GET', path: '/r' }).catch((x: unknown) => x);
  assert.ok(e instanceof InventoryUnavailableError);
  assert.equal(e.code, 'TIMEOUT');
  assert.equal(stubborn.api.length, 2);
});

test('opts.timeoutMs ghi đè theo call', async () => {
  const h = harness((req) => hang(req), { timeoutMs: 60_000, retry: { maxAttempts: 1 } });
  const t0 = Date.now();
  await assert.rejects(h.client.request({ method: 'GET', path: '/r', options: { timeoutMs: 20 } }), { code: 'TIMEOUT' });
  assert.ok(Date.now() - t0 < 2000);
});

test('AbortSignal của caller → ABORTED, không retry (cả khi đang chờ backoff)', async () => {
  const ctrl = new AbortController();
  const h = harness((req) => {
    setTimeout(() => ctrl.abort(), 5);
    return hang(req);
  });
  const e = await h.client.request({ method: 'GET', path: '/r', options: { signal: ctrl.signal } }).catch((x: unknown) => x);
  assert.ok(e instanceof InventoryUnavailableError);
  assert.equal(e.code, 'ABORTED');
  assert.equal(e.retryable, false);
  assert.equal(h.api.length, 1);

  const c2 = new AbortController();
  const b = harness(() => apiError(503, 'SERVICE_UNAVAILABLE'), {
    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        c2.abort();
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      }),
  });
  await assert.rejects(b.client.request({ method: 'GET', path: '/r', options: { signal: c2.signal } }), { code: 'ABORTED' });
  assert.equal(b.api.length, 1);

  const pre = new AbortController();
  pre.abort();
  const p = harness(() => json(200, {}));
  await assert.rejects(p.client.request({ method: 'GET', path: '/r', options: { signal: pre.signal } }), { code: 'ABORTED' });
  assert.equal(p.api.length, 0);
});
