import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRateLimitStore, PostgresRateLimitStore } from '../src/infrastructure/rate-limit/store.js';
import { decision, takeToken } from '../src/infrastructure/rate-limit/token-bucket.js';
import { FakeClock } from './support/clock.js';
import { createHarness, type Harness } from './support/harness.js';

describe('rate limit: token bucket thuần + memory store (P3-05)', () => {
  it('bucket mới đầy, nạp limit/60 token mỗi giây, không vượt dung lượng, từ chối không tốn token', () => {
    let s = takeToken(undefined, 0, 60).state;
    assert.equal(s.tokens, 59);
    for (let i = 0; i < 59; i++) s = takeToken(s, 0, 60).state;
    const denied = takeToken(s, 0, 60);
    assert.equal(denied.allowed, false);
    assert.equal(denied.state.tokens, 0);
    const d = decision(false, denied.state.tokens, 60);
    assert.deepEqual(d, { allowed: false, limit: 60, remaining: 0, resetSeconds: 60, retryAfterSeconds: 1 });
    assert.equal(takeToken(denied.state, 1000, 60).allowed, true); // 1s → 1 token
    assert.equal(takeToken(s, 3_600_000, 60).state.tokens, 59); // nạp tối đa 60 rồi lấy 1
    assert.equal(takeToken(s, -5000, 60).allowed, false); // đồng hồ lùi: không nạp thêm
  });

  it('MemoryRateLimitStore theo FakeClock: Retry-After/Reset đúng, key tách biệt, giảm limit thì kẹp theo dung lượng mới', async () => {
    const clock = new FakeClock(new Date('2026-01-01T00:00:00Z'));
    const store = new MemoryRateLimitStore(clock);
    const r = [];
    for (let i = 0; i < 4; i++) r.push(await store.take('a', 3));
    assert.deepEqual(r.map((x) => x.allowed), [true, true, true, false]);
    assert.deepEqual(r.map((x) => x.remaining), [2, 1, 0, 0]);
    assert.equal(r[3]!.retryAfterSeconds, 20); // 3/phút = 1 token / 20s
    assert.equal(r[3]!.resetSeconds, 60);
    assert.equal((await store.take('b', 3)).allowed, true);
    clock.advance(19_000);
    assert.equal((await store.take('a', 3)).allowed, false);
    clock.advance(1_000);
    const ok = await store.take('a', 3);
    assert.equal(ok.allowed, true);
    assert.equal(ok.remaining, 0);
    clock.advance(120_000);
    const lowered = await store.take('a', 2); // đầy theo limit mới = 2
    assert.equal(lowered.remaining, 1);
    clock.advance(60_000);
    assert.equal(await store.purge(), 2); // cả a, b đã đầy lại ⇒ xóa
    assert.equal(store.size, 0);
  });
});

describe('rate limit E2E với store postgres (P3-05)', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness({ RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_STORE: 'postgres', TOKEN_RATE_LIMIT_PER_MINUTE: '10' });
  });
  after(async () => h?.close());

  it('theo app: header X-RateLimit-*, vượt → 429 RATE_LIMITED + Retry-After; chung mọi credential + tenant của app; app khác độc lập', async () => {
    await h.admin.createApplication({ code: 'limited', name: 'Limited', rateLimitPerMinute: 5 });
    const a = await h.client({ appCode: 'limited', tenantCode: 't1' });
    const a2 = await h.client({ appCode: 'limited', tenantCode: 't2' }); // credential + tenant khác, cùng app
    const other = await h.client({ appCode: 'other', tenantCode: 't1' });

    const first = await a.get('/v1/warehouses');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-ratelimit-limit'), '5');
    assert.equal(first.headers.get('x-ratelimit-remaining'), '4');
    assert.ok(Number(first.headers.get('x-ratelimit-reset')) >= 1);
    for (let i = 0; i < 3; i++) assert.equal((await a.get('/v1/warehouses')).status, 200);
    const last = await a2.get('/v1/warehouses');
    assert.equal(last.status, 200);
    assert.equal(last.headers.get('x-ratelimit-remaining'), '0');

    const limited = await a2.get('/v1/warehouses');
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.ok(limited.body.error.requestId);
    const retry = Number(limited.headers.get('retry-after'));
    assert.ok(retry >= 1 && retry <= 12, 'Retry-After ' + retry);
    assert.equal(limited.body.error.details.retryAfterSeconds, retry);
    assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
    // mutation cũng bị chặn trước khi chạm DB nghiệp vụ
    assert.equal((await a.post('/v1/warehouses', { code: 'W9', name: 'W9' })).status, 429);
    assert.equal((await h.query("SELECT count(*)::int AS n FROM warehouses WHERE code = 'W9'"))[0].n, 0);

    const o = await other.get('/v1/warehouses');
    assert.equal(o.status, 200);
    assert.equal(o.headers.get('x-ratelimit-limit'), '600');
    // endpoint public không bị giới hạn / không có header
    const live = await fetch(h.baseUrl + '/health/live');
    assert.equal(live.status, 200);
    assert.equal(live.headers.get('x-ratelimit-limit'), null);
  });

  it('30 request song song, limit 5 → đúng 5 qua (khóa hàng trong rate_limit_take)', async () => {
    await h.admin.createApplication({ code: 'burst', name: 'Burst', rateLimitPerMinute: 5 });
    const b = await h.client({ appCode: 'burst', tenantCode: 't1' });
    const rs = await Promise.all(Array.from({ length: 30 }, () => b.get('/v1/warehouses')));
    assert.equal(rs.filter((r) => r.status === 200).length, 5);
    assert.equal(rs.filter((r) => r.status === 429).length, 25);
  });

  it('PostgresRateLimitStore: nhiều instance (2 store) dùng chung bucket; purge bucket idle', async () => {
    const s1 = new PostgresRateLimitStore(h.created.db);
    const s2 = new PostgresRateLimitStore(h.created.db);
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? s1 : s2).take('shared-test', 4)));
    assert.equal(rs.filter((r) => r.allowed).length, 4);
    await h.query("UPDATE rate_limit_buckets SET updated_at = now() - interval '11 minutes' WHERE key = 'shared-test'");
    assert.ok((await s1.purge()) >= 1);
    assert.equal((await h.query("SELECT count(*)::int AS n FROM rate_limit_buckets WHERE key = 'shared-test'"))[0].n, 0);
    assert.equal((await s2.take('shared-test', 4)).remaining, 3); // vắng = đầy
  });

  it('admin đổi rate_limit_per_minute → áp dụng ngay (cache tắt trong test) + audit', async () => {
    await h.admin.createApplication({ code: 'change', name: 'Change', rateLimitPerMinute: 1 });
    const c = await h.client({ appCode: 'change', tenantCode: 't1' });
    assert.equal((await c.get('/v1/warehouses')).status, 200);
    assert.equal((await c.get('/v1/warehouses')).status, 429);
    await h.admin.setApplicationRateLimit('change', 120);
    await new Promise((r) => setTimeout(r, 600)); // 2 token/s
    const after = await c.get('/v1/warehouses');
    assert.equal(after.status, 200);
    assert.equal(after.headers.get('x-ratelimit-limit'), '120');
    const audit = await h.query("SELECT changes FROM audit_logs WHERE action = 'application.rate_limit_changed'");
    assert.deepEqual(audit[0].changes, { from: 1, to: 120 });
    await assert.rejects(h.admin.setApplicationRateLimit('change', 0), /per-minute/);
  });

  it('token endpoint: giới hạn theo IP (TOKEN_RATE_LIMIT_PER_MINUTE) → 429 + Retry-After, kể cả client hợp lệ', async () => {
    const c = await h.client({ appCode: 'tok', tenantCode: 't1' });
    let limited: Awaited<ReturnType<Harness['token']>> | undefined;
    for (let i = 0; i < 12 && !limited; i++) {
      const r = await h.token(c.clientId, c.clientSecret);
      if (r.status === 429) limited = r;
      else assert.equal(r.status, 200);
    }
    assert.ok(limited, 'phải bị 429');
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.equal(limited.headers.get('x-ratelimit-limit'), '10');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal(limited.headers.get('cache-control'), 'no-store');
  });
});
