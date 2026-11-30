import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eventTypeMatches, isKnownEventPattern } from '@inventory-platform/contracts';
import { SecretBox, signWebhook, verifyWebhookSignature } from '../src/infrastructure/webhooks/crypto.js';
import { WebhookDispatcher, type DispatcherOptions } from '../src/infrastructure/webhooks/dispatcher.js';
import { backoffSeconds, redactEventData } from '../src/infrastructure/webhooks/routing.js';
import { postWebhook } from '../src/infrastructure/webhooks/sender.js';
import { assertAllowedWebhookUrl, isBlockedAddress } from '../src/infrastructure/webhooks/url-guard.js';
import { FakeClock } from './support/clock.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

const MASTER_KEY = randomBytes(32).toString('base64');

interface Hit {
  path: string;
  headers: http.IncomingHttpHeaders;
  raw: string;
  body: any;
}

/** Endpoint nhận webhook giả (127.0.0.1). respond(hit) → status. */
async function receiver(respond: (h: Hit) => number = () => 200) {
  const hits: Hit[] = [];
  const state = { respond };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const hit = { path: req.url ?? '', headers: req.headers, raw, body: raw ? JSON.parse(raw) : null };
      hits.push(hit);
      const s = state.respond(hit);
      res.writeHead(s, s >= 300 && s < 400 ? { location: 'http://169.254.169.254/' } : {});
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    hits,
    state,
    port,
    url: (p = '/hook') => 'http://127.0.0.1:' + port + p,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('webhook primitives (P3-03)', () => {
  it('SSRF guard: chặn loopback/private/link-local/metadata/IPv4-mapped; cho IP công khai', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '224.0.0.1']) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '172.32.0.1']) assert.equal(isBlockedAddress(ip), false, ip);
    const strict = { allowHttp: false, allowPrivateNetworks: false };
    for (const [url, reason] of [
      ['http://example.com/h', 'SCHEME'],
      ['ftp://example.com/h', 'SCHEME'],
      ['https://user:pw@example.com/h', 'CREDENTIALS'],
      ['https://127.0.0.1/h', 'PRIVATE_NETWORK'],
      ['https://169.254.169.254/latest/meta-data', 'PRIVATE_NETWORK'],
      ['https://[::1]/h', 'PRIVATE_NETWORK'],
      ['https://localhost/h', 'PRIVATE_NETWORK'],
      ['https://api.localhost/h', 'PRIVATE_NETWORK'],
    ] as const) {
      assert.throws(() => assertAllowedWebhookUrl(url, strict), (e: any) => e.code === 'WEBHOOK_URL_NOT_ALLOWED' && e.details?.reason === reason, url);
    }
    assert.equal(assertAllowedWebhookUrl('https://hooks.example.com/inv?x=1', strict).host, 'hooks.example.com');
    assert.ok(assertAllowedWebhookUrl('http://canteen-api:3000/h', { allowHttp: true, allowPrivateNetworks: true }));
  });

  it('SSRF lúc gửi: tên miền phân giải ra loopback và IP literal nội bộ bị chặn trước khi kết nối', async () => {
    const rcv = await receiver();
    try {
      const viaDns = await postWebhook('http://localhost:' + rcv.port + '/h', {}, '{}', { timeoutMs: 2000, allowPrivateNetworks: false });
      assert.equal(viaDns.ok, false);
      assert.match(viaDns.error!, /SSRF/);
      const literal = await postWebhook(rcv.url(), {}, '{}', { timeoutMs: 2000, allowPrivateNetworks: false });
      assert.match(literal.error!, /SSRF/);
      assert.equal(rcv.hits.length, 0);
      const ok = await postWebhook('http://localhost:' + rcv.port + '/h', {}, '{}', { timeoutMs: 2000, allowPrivateNetworks: true });
      assert.equal(ok.ok, true);
      rcv.state.respond = () => 302;
      const redirect = await postWebhook(rcv.url(), {}, '{}', { timeoutMs: 2000, allowPrivateNetworks: true });
      assert.equal(redirect.ok, false);
      assert.equal(redirect.status, 302);
      assert.equal(rcv.hits.length, 2, 'không theo redirect');
    } finally {
      await rcv.close();
    }
  });

  it('AES-GCM round-trip, sửa ciphertext bị phát hiện; HMAC ký/verify + chống replay theo timestamp', () => {
    const box = new SecretBox(MASTER_KEY, 1);
    const blob = box.encrypt('whsec_abc');
    assert.equal(box.decrypt(blob, 1), 'whsec_abc');
    assert.ok(!blob.includes(Buffer.from('whsec_abc')));
    const bad = Buffer.from(blob);
    bad[bad.length - 1]! ^= 1;
    assert.throws(() => box.decrypt(bad, 1));
    assert.throws(() => box.decrypt(blob, 2), /key_version/);
    const sig = signWebhook('s3cret', 1764403200, '{"a":1}');
    assert.match(sig, /^v1=[0-9a-f]{64}$/);
    assert.equal(verifyWebhookSignature('s3cret', 1764403200, '{"a":1}', sig, 1764403200 + 10), true);
    assert.equal(verifyWebhookSignature('s3cret', 1764403200, '{"a":2}', sig, 1764403200), false);
    assert.equal(verifyWebhookSignature('other', 1764403200, '{"a":1}', sig, 1764403200), false);
    assert.equal(verifyWebhookSignature('s3cret', 1764403200, '{"a":1}', sig, 1764403200 + 301), false);
  });

  it('mẫu event, backoff, redaction', () => {
    assert.equal(eventTypeMatches('inventory.stock.*', 'inventory.stock.imported'), true);
    assert.equal(eventTypeMatches('inventory.stock.*', 'inventory.stocktaking.completed'), false);
    assert.equal(eventTypeMatches('*', 'inventory.batch.expired'), true);
    assert.equal(isKnownEventPattern('inventory.stock.*'), true);
    assert.equal(isKnownEventPattern('inventory.stok.*'), false);
    assert.equal(isKnownEventPattern('inventory.*.imported'), false);
    assert.equal(isKnownEventPattern('inventory.stock.imported'), true);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map((n) => backoffSeconds(n, () => 0.5)), [60, 300, 1800, 7200, 43200, 86400, 86400]);
    assert.equal(backoffSeconds(1, () => 0), 48);
    assert.equal(backoffSeconds(1, () => 1), 72);
    const data = {
      sourceWarehouseId: 'w1',
      targetWarehouseId: 'w2',
      lines: [
        { warehouseId: 'w1', itemId: 'i1', externalProductId: 'p-other-app', quantity: '-1' },
        { warehouseId: 'w2', itemId: 'i1', externalProductId: 'p-other-app', quantity: '1' },
      ],
    };
    const r = redactEventData(data, new Set(['w1']), new Map([['i1', ['mine']]])) as any;
    assert.deepEqual(r.lines, [{ warehouseId: 'w1', itemId: 'i1', externalProductId: 'mine', externalProductIds: ['mine'], quantity: '-1' }]);
    const none = redactEventData(data, 'ALL', new Map()) as any;
    assert.deepEqual(none.lines.map((l: any) => [l.externalProductId, l.externalProductIds]), [[null, []], [null, []]]);
  });
});

describe('webhooks e2e (P3-03)', () => {
  let h: Harness;
  let canteen: Api;
  let retail: Api;
  let w1: string;
  let w2: string;
  let seq = 0;

  const dispatcher = (o: Partial<DispatcherOptions> = {}) =>
    new WebhookDispatcher(h.created.db, { secretBox: new SecretBox(MASTER_KEY, 1), allowPrivateNetworks: true, timeoutMs: 2000, ...o });
  const newItem = async (api: Api, extra: Record<string, unknown> = {}) => {
    const sku = 'WH' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (warehouseId: string, line: Record<string, unknown>) => {
    const r = await canteen.post('/v1/stock/imports', { warehouseId, lines: [line] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const subscribe = async (api: Api, body: Record<string, unknown>) => {
    const r = await api.post('/v1/webhooks', body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  /** Xả mọi event cũ trước khi test bắt đầu đếm. */
  const drain = async () => {
    for (let i = 0; i < 20; i++) if ((await dispatcher().fanOut()).events === 0) break;
  };

  before(async () => {
    h = await createHarness({ INVENTORY_MASTER_KEY: MASTER_KEY, WEBHOOK_ALLOW_HTTP: 'true', WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
    canteen = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = (await canteen.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await canteen.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'STORE' })).body.id;
    retail = await h.client({ appCode: 'retail', tenantCode: 't1' });
    await h.admin.grantWarehouse({ appCode: 'retail', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ'] });
  });
  after(async () => h?.close());

  it('tạo: secret trả MỘT lần (replay idempotency → null, GET không có), lưu mã hóa; quản lý theo ownership/scope/quyền kho', async () => {
    const key = 'create-' + Date.now();
    const r = await canteen.post('/v1/webhooks', { url: 'http://127.0.0.1:9/hook', eventTypes: ['inventory.stock.*'], description: 'test' }, key);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.secret, /^whsec_[A-Za-z0-9_-]{43}$/);
    assert.equal(r.body.secretHint, r.body.secret.slice(-4));
    assert.equal(r.body.status, 'ACTIVE');
    const replay = await canteen.post('/v1/webhooks', { url: 'http://127.0.0.1:9/hook', eventTypes: ['inventory.stock.*'], description: 'test' }, key);
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.body.id, r.body.id);
    assert.equal(replay.body.secret, null);
    const got = await canteen.get('/v1/webhooks/' + r.body.id);
    assert.equal(got.status, 200);
    assert.equal('secret' in got.body, false);
    const secret = r.body.secret as string;
    const leaks = await h.query("SELECT count(*)::int AS n FROM (SELECT response_body::text AS t FROM idempotency_keys UNION ALL SELECT changes::text FROM audit_logs WHERE changes IS NOT NULL UNION ALL SELECT encode(secret_ciphertext, 'escape') FROM webhook_subscriptions) x WHERE t LIKE '%' || $1 || '%'", [secret]);
    assert.equal(leaks[0].n, 0, 'secret không được lưu plaintext');
    assert.equal((await h.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'webhook.created' AND resource_id = $1", [r.body.id]))[0].n, 1);

    // app khác → 404; thiếu scope → 403; kho không có READ → 403; event lạ → 400
    assert.equal((await retail.get('/v1/webhooks/' + r.body.id)).status, 404);
    assert.equal((await retail.get('/v1/webhooks/' + r.body.id + '/deliveries')).status, 404);
    assert.equal((await retail.patch('/v1/webhooks/' + r.body.id, { version: 1, status: 'PAUSED' })).status, 404);
    assert.equal((await retail.req('DELETE', '/v1/webhooks/' + r.body.id)).status, 404);
    assert.equal((await retail.get('/v1/webhooks')).body.data.length, 0);
    const noScope = await h.client({ appCode: 'vending', tenantCode: 't1', tokenScopes: ['stock:read'] });
    assert.equal((await noScope.get('/v1/webhooks')).status, 403);
    const denied = await retail.post('/v1/webhooks', { url: 'http://127.0.0.1:9/h', eventTypes: ['*'], warehouseIds: [w2] });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'WAREHOUSE_ACCESS_DENIED');
    const badType = await canteen.post('/v1/webhooks', { url: 'http://127.0.0.1:9/h', eventTypes: ['inventory.stok.*'] });
    assert.equal(badType.status, 400);
    const strange = await canteen.post('/v1/webhooks', { url: 'http://127.0.0.1:9/h', eventTypes: ['*'], tenantId: 'x' });
    assert.equal(strange.status, 400);

    // PATCH: version, rotateSecret
    const stale = await canteen.patch('/v1/webhooks/' + r.body.id, { version: 99, status: 'PAUSED' });
    assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
    const rot = await canteen.patch('/v1/webhooks/' + r.body.id, { version: 1, rotateSecret: true, eventTypes: ['*'] });
    assert.equal(rot.status, 200, JSON.stringify(rot.body));
    assert.match(rot.body.secret, /^whsec_/);
    assert.notEqual(rot.body.secret, secret);
    assert.deepEqual([rot.body.version, rot.body.eventTypes], [2, ['*']]);
    const del = await canteen.req('DELETE', '/v1/webhooks/' + r.body.id);
    assert.equal(del.status, 200);
    assert.equal(del.body.status, 'DELETED');
    assert.equal((await canteen.get('/v1/webhooks/' + r.body.id)).status, 404);
  });

  it('gửi: chữ ký HMAC đúng, chỉ event sau khi đăng ký, lọc theo quyền READ kho + warehouseIds, payload riêng từng app', async () => {
    const rc = await receiver();
    const rr = await receiver();
    try {
      const before = await newItem(canteen);
      await receive(w1, { itemId: before, quantity: '1' });
      await drain();
      const subC = await subscribe(canteen, { url: rc.url('/c'), eventTypes: ['*'] });
      const subR = await subscribe(retail, { url: rr.url('/r'), eventTypes: ['inventory.stock.*'] });
      const subC2 = await subscribe(canteen, { url: rc.url('/c-w2'), eventTypes: ['inventory.stock.imported'], warehouseIds: [w2] });

      const item = await newItem(canteen, { externalProductId: 'p-milk' });
      const imp1 = await receive(w1, { externalProductId: 'p-milk', quantity: '10' });
      const imp2 = await receive(w2, { itemId: item, quantity: '5' });
      const tr = await canteen.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '4' }] });
      assert.equal(tr.status, 201, JSON.stringify(tr.body));

      const r = await dispatcher().runOnce();
      assert.equal(r.deliver.failed.length + r.deliver.dead.length, 0, JSON.stringify(r));
      const byPath = (rcv: typeof rc, p: string) => rcv.hits.filter((x) => x.path === p).map((x) => x.body.type);
      assert.deepEqual(byPath(rc, '/c'), ['inventory.item.created', 'inventory.stock.imported', 'inventory.stock.imported', 'inventory.stock.transferred']);
      assert.deepEqual(byPath(rc, '/c-w2'), ['inventory.stock.imported']);
      assert.equal(rc.hits.find((x) => x.path === '/c-w2')!.body.data.documentId, imp2.document.id);
      // retail chỉ có READ W1: thấy nhập W1 + chân W1 của chuyển kho; không thấy nhập W2, không thấy item.created (không đăng ký)
      assert.deepEqual(byPath(rr, '/r'), ['inventory.stock.imported', 'inventory.stock.transferred']);
      const rImp = rr.hits[0]!.body;
      assert.equal(rImp.data.documentId, imp1.document.id);
      const rTr = rr.hits[1]!.body;
      assert.deepEqual(rTr.data.lines.map((l: any) => l.warehouseId), [w1]);
      // mapping p-milk thuộc canteen: retail không thấy, canteen thấy
      assert.deepEqual([rImp.data.lines[0].externalProductId, rImp.data.lines[0].externalProductIds], [null, []]);
      const cImp = rc.hits.find((x) => x.path === '/c' && x.body.data.documentId === imp1.document.id)!.body;
      assert.deepEqual([cImp.data.lines[0].externalProductId, cImp.data.lines[0].externalProductIds], ['p-milk', ['p-milk']]);
      assert.deepEqual(rc.hits.find((x) => x.path === '/c' && x.body.type === 'inventory.item.created')!.body.data.externalProductIds, ['p-milk']);

      for (const [hit, secret] of [...rc.hits.map((x) => [x, subC.secret] as const).filter(([x]) => x.path === '/c'), ...rr.hits.map((x) => [x, subR.secret] as const)]) {
        const ts = Number(hit.headers['x-inventory-timestamp']);
        assert.ok(Math.abs(ts - Date.now() / 1000) < 60);
        assert.equal(verifyWebhookSignature(secret, ts, hit.raw, String(hit.headers['x-inventory-signature']), Date.now() / 1000), true);
        assert.equal(hit.headers['x-inventory-event-id'], hit.body.id);
        assert.equal(hit.headers['x-inventory-event-type'], hit.body.type);
        assert.equal(hit.headers['content-type'], 'application/json');
        assert.equal(hit.body.version, 1);
        assert.ok(hit.body.correlationId);
      }
      const c2hit = rc.hits.find((x) => x.path === '/c-w2')!;
      assert.equal(verifyWebhookSignature(subC.secret, Number(c2hit.headers['x-inventory-timestamp']), c2hit.raw, String(c2hit.headers['x-inventory-signature']), Date.now() / 1000), false, 'secret của subscription khác không verify được');

      const dl = await canteen.get('/v1/webhooks/' + subC.id + '/deliveries');
      assert.equal(dl.status, 200);
      assert.equal(dl.body.data.length, 4);
      assert.ok(dl.body.data.every((d: any) => d.status === 'SUCCEEDED' && d.attemptCount === 1 && d.lastResponseStatus === 200 && d.nextAttemptAt === null));
      assert.equal((await canteen.get('/v1/webhooks/' + subC.id)).body.lastSuccessAt !== null, true);
      // chạy lại: không gửi gì thêm
      const again = await dispatcher().runOnce();
      assert.deepEqual([again.fanOut.events, again.deliver.claimed], [0, 0]);
      for (const s of [subC, subC2]) await canteen.req('DELETE', '/v1/webhooks/' + s.id);
      await retail.req('DELETE', '/v1/webhooks/' + subR.id);
    } finally {
      await rc.close();
      await rr.close();
    }
  });

  it('2 dispatcher song song: mỗi event tới đúng 1 lần', async () => {
    const rcv = await receiver();
    try {
      await drain();
      const sub = await subscribe(canteen, { url: rcv.url(), eventTypes: ['inventory.stock.imported'] });
      const item = await newItem(canteen);
      await Promise.all(Array.from({ length: 30 }, () => receive(w1, { itemId: item, quantity: '1' })));
      const opts = { batchSize: 7, concurrency: 4 };
      await Promise.all([dispatcher(opts).runOnce(10), dispatcher(opts).runOnce(10), dispatcher(opts).runOnce(10)]);
      await dispatcher(opts).runOnce(10);
      const ids = rcv.hits.map((x) => x.body.id);
      assert.equal(ids.length, 30);
      assert.equal(new Set(ids).size, 30, 'không gửi trùng');
      const rows = await h.query('SELECT status, attempt_count FROM webhook_deliveries WHERE subscription_id = $1', [sub.id]);
      assert.equal(rows.length, 30);
      assert.ok(rows.every((r) => r.status === 'SUCCEEDED' && r.attempt_count === 1));
      assert.equal((await h.query("SELECT count(*)::int AS n FROM outbox_events WHERE status = 'PENDING'"))[0].n, 0);
      await canteen.req('DELETE', '/v1/webhooks/' + sub.id);
    } finally {
      await rcv.close();
    }
  });

  it('retry/backoff → DEAD, replay; thất bại liên tiếp → DISABLED + audit; PAUSED giữ hàng đợi; mất quyền kho → DEAD không gửi', async () => {
    const rcv = await receiver(() => 500);
    try {
      await drain();
      const sub = await subscribe(canteen, { url: rcv.url('/a'), eventTypes: ['inventory.stock.imported'] });
      const item = await newItem(canteen);
      await receive(w1, { itemId: item, quantity: '1' });
      const clock = new FakeClock();
      const d = () => dispatcher({ clock, maxAttempts: 3, disableAfterFailures: 0, random: () => 0.5 });
      const delivery = async () => (await canteen.get('/v1/webhooks/' + sub.id + '/deliveries')).body.data[0];

      let r = await d().runOnce();
      assert.equal(r.deliver.failed.length, 1);
      let dv = await delivery();
      assert.deepEqual([dv.status, dv.attemptCount, dv.lastResponseStatus, dv.lastError], ['FAILED', 1, 500, 'HTTP 500']);
      assert.equal(new Date(dv.nextAttemptAt).getTime(), clock.now().getTime() + 60_000);
      r = await d().runOnce();
      assert.equal(r.deliver.claimed, 0, 'chưa tới hạn retry');
      clock.advance(60_000);
      r = await d().runOnce();
      dv = await delivery();
      assert.deepEqual([dv.status, dv.attemptCount], ['FAILED', 2]);
      assert.equal(new Date(dv.nextAttemptAt).getTime(), clock.now().getTime() + 300_000);
      clock.advance(300_000);
      r = await d().runOnce();
      assert.equal(r.deliver.dead.length, 1);
      dv = await delivery();
      assert.deepEqual([dv.status, dv.attemptCount, dv.nextAttemptAt], ['DEAD', 3, null]);
      assert.equal(rcv.hits.length, 3);
      assert.deepEqual(rcv.hits.map((x) => x.headers['x-inventory-delivery-attempt']), ['1', '2', '3']);
      assert.equal(new Set(rcv.hits.map((x) => x.body.id)).size, 1, 'cùng event id mọi lần retry');
      clock.advance(86400_000);
      assert.equal((await d().runOnce()).deliver.claimed, 0, 'DEAD không tự gửi lại');

      // replay → gửi lại ngay
      rcv.state.respond = () => 204;
      const rp = await canteen.post('/v1/webhooks/deliveries/' + dv.id + '/replay');
      assert.equal(rp.status, 200, JSON.stringify(rp.body));
      assert.deepEqual([rp.body.status, rp.body.attemptCount, rp.body.replayCount], ['PENDING', 0, 1]);
      assert.equal((await retail.post('/v1/webhooks/deliveries/' + dv.id + '/replay')).status, 404);
      r = await dispatcher().runOnce();
      assert.equal(r.deliver.succeeded.length, 1);
      dv = await delivery();
      assert.deepEqual([dv.status, dv.lastResponseStatus, dv.lastError], ['SUCCEEDED', 204, null]);
      assert.equal(rcv.hits.length, 4);

      // tự DISABLED sau 2 lần thất bại liên tiếp
      rcv.state.respond = () => 503;
      await receive(w1, { itemId: item, quantity: '1' });
      await receive(w1, { itemId: item, quantity: '1' });
      r = await dispatcher({ disableAfterFailures: 2 }).runOnce();
      assert.deepEqual(r.deliver.disabledSubscriptions, [sub.id]);
      let s = (await canteen.get('/v1/webhooks/' + sub.id)).body;
      assert.deepEqual([s.status, s.consecutiveFailures, s.disabledReason], ['DISABLED', 2, '2 lần gửi thất bại liên tiếp']);
      const audit = await h.query("SELECT actor, application_id FROM audit_logs WHERE action = 'webhook.disabled' AND resource_id = $1", [sub.id]);
      assert.equal(audit.length, 1);
      assert.equal(audit[0].actor, 'system:webhook-dispatcher');
      const failedId = (await canteen.get('/v1/webhooks/' + sub.id + '/deliveries?status=FAILED')).body.data[0].id;
      const blocked = await canteen.post('/v1/webhooks/deliveries/' + failedId + '/replay');
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.error.code, 'WEBHOOK_NOT_ACTIVE');

      // PAUSED: event mới vẫn vào hàng đợi nhưng không gửi; bật lại → gửi hết
      s = (await canteen.patch('/v1/webhooks/' + sub.id, { version: s.version, status: 'PAUSED' })).body;
      assert.equal(s.status, 'PAUSED');
      rcv.state.respond = () => 200;
      await receive(w1, { itemId: item, quantity: '1' });
      const hitsBefore = rcv.hits.length;
      r = await dispatcher().runOnce();
      assert.deepEqual([r.fanOut.deliveries, r.deliver.claimed, rcv.hits.length], [1, 0, hitsBefore]);
      s = (await canteen.patch('/v1/webhooks/' + sub.id, { version: s.version, status: 'ACTIVE' })).body;
      assert.deepEqual([s.status, s.consecutiveFailures, s.disabledReason], ['ACTIVE', 0, null]);
      clock.advance(3 * 86400_000);
      r = await dispatcher({ clock }).runOnce();
      assert.equal(r.deliver.succeeded.length, 3, JSON.stringify(r.deliver));
      await canteen.req('DELETE', '/v1/webhooks/' + sub.id);

      // retail mất READ W1 giữa fan-out và lúc gửi → DEAD, không gửi
      const subR = await subscribe(retail, { url: rcv.url('/r'), eventTypes: ['inventory.stock.imported'] });
      await receive(w1, { itemId: item, quantity: '1' });
      assert.equal((await dispatcher().fanOut()).deliveries, 1);
      await h.admin.revokeWarehouse({ appCode: 'retail', tenantCode: 't1', warehouseCode: 'W1' });
      const n = rcv.hits.length;
      r = await dispatcher().runOnce();
      assert.equal(r.deliver.dead.length, 1);
      assert.equal(rcv.hits.length, n);
      const rd = (await retail.get('/v1/webhooks/' + subR.id + '/deliveries')).body.data[0];
      assert.match(rd.lastError, /không còn quyền READ/);
      // không còn READ ⇒ event mới của W1 không tạo delivery
      await receive(w1, { itemId: item, quantity: '1' });
      assert.equal((await dispatcher().fanOut()).deliveries, 0);
      await h.admin.grantWarehouse({ appCode: 'retail', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ'] });
      await retail.req('DELETE', '/v1/webhooks/' + subR.id);
    } finally {
      await rcv.close();
    }
  });

  it('SSRF lúc gửi khi WEBHOOK_ALLOW_PRIVATE_NETWORKS tắt: delivery FAILED, endpoint nội bộ không nhận gì', async () => {
    const rcv = await receiver();
    try {
      await drain();
      const sub = await subscribe(canteen, { url: rcv.url(), eventTypes: ['inventory.stock.imported'] });
      const item = await newItem(canteen);
      await receive(w1, { itemId: item, quantity: '1' });
      const r = await dispatcher({ allowPrivateNetworks: false }).runOnce();
      assert.equal(r.deliver.failed.length, 1);
      assert.equal(rcv.hits.length, 0);
      const dv = (await canteen.get('/v1/webhooks/' + sub.id + '/deliveries')).body.data[0];
      assert.match(dv.lastError, /SSRF/);
      await canteen.req('DELETE', '/v1/webhooks/' + sub.id);
    } finally {
      await rcv.close();
    }
  });
});
