import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BatchExpiryJob } from '../src/infrastructure/jobs/batch-expiry.job.js';
import { FakeClock } from './support/clock.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-09 job lô hết hạn: theo timezone tenant (FakeClock), 1 event/lô, không phát trùng giữa nhiều worker. */
describe('batch expiry job (P2-09)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let seq = 0;

  const newItem = async (a: Api = api) => {
    const sku = 'BX' + ++seq;
    const r = await a.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', trackingType: 'BATCH' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (a: Api, warehouseId: string, itemId: string, quantity: string, batchNumber: string, expiresOn: string) => {
    const r = await a.post('/v1/stock/imports', { warehouseId, lines: [{ itemId, quantity, batch: { batchNumber, expiresOn } }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const [b] = await h.query('SELECT id FROM inventory_batches WHERE item_id = $1 AND batch_number = $2', [itemId, batchNumber]);
    return b.id as string;
  };
  const at = (iso: string) => new FakeClock(new Date(iso));
  const job = (clock: FakeClock, batchSize?: number) => new BatchExpiryJob(h.created.db, { clock, batchSize });
  const events = async (batchIds: string[]) =>
    (await h.query("SELECT aggregate_id, payload FROM outbox_events WHERE event_type = 'inventory.batch.expired' AND aggregate_id = ANY($1::uuid[]) ORDER BY id", [batchIds])).map(
      (r) => ({ batchId: r.aggregate_id as string, ...r.payload }),
    );

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' }); // Asia/Ho_Chi_Minh (UTC+7)
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
  });
  after(async () => h?.close());

  it('hết hạn = expires_on < hôm nay theo timezone tenant; 1 event/lô kèm tồn theo kho; lô hết tồn chỉ đánh dấu; CLOSED bỏ qua; chạy lại không phát trùng', async () => {
    const t1 = await h.tenantId('t1');
    const item = await newItem();
    const a = await receive(api, w1, item, '5', 'A', '2030-01-10');
    const b = await receive(api, w1, item, '4', 'B', '2030-01-20');
    const empty = await receive(api, w1, item, '2', 'C', '2030-01-05');
    const closed = await receive(api, w1, item, '1', 'D', '2030-01-08');
    for (const [batchId, quantity] of [[empty, '2'], [closed, '1']] as const) {
      const ex = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity, batchId }] });
      assert.equal(ex.status, 201, JSON.stringify(ex.body));
    }
    const d = (await api.get('/v1/batches/' + closed)).body;
    assert.equal((await api.patch('/v1/batches/' + closed, { status: 'CLOSED', version: d.version })).status, 200);
    const res = await api.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', batchId: a }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const all = [a, b, empty, closed];

    // 23:30 ngày 10/01 giờ VN: A hết hạn vào cuối ngày nên chưa hết hạn; C (05/01) hết hạn nhưng không còn tồn
    const r1 = await job(at('2030-01-10T16:30:00Z')).runOnce(t1);
    assert.deepEqual([r1.marked, r1.emitted, r1.failed], [1, [], []]);
    assert.deepEqual(await events(all), []);
    const marks = await h.query('SELECT batch_id, detected_on, event_emitted FROM batch_expiry_notifications WHERE batch_id = ANY($1::uuid[])', [all]);
    assert.deepEqual(marks.map((m) => [m.batch_id, m.detected_on, m.event_emitted]), [[empty, '2030-01-10', false]]);

    // 00:30 ngày 11/01 giờ VN (17:30Z ngày 10) → A hết hạn
    const r2 = await job(at('2030-01-10T17:30:00Z')).runOnce(t1);
    assert.deepEqual([r2.marked, r2.emitted], [1, [a]]);
    const [ev] = await events(all);
    assert.equal(ev.type, 'inventory.batch.expired');
    assert.equal(ev.tenantId, t1);
    assert.equal(ev.correlationId, undefined);
    assert.deepEqual(ev.data, {
      batchId: a,
      itemId: item,
      sku: 'BX' + seq,
      batchNumber: 'A',
      expiresOn: '2030-01-10',
      detectedOn: '2030-01-11',
      status: 'ACTIVE',
      warehouses: [{ warehouseId: w1, warehouseCode: 'W1', onHand: '5', reserved: '2' }],
    });

    const again = await job(at('2030-01-12T00:00:00Z')).runOnce(t1);
    assert.deepEqual([again.marked, again.emitted], [0, []]);

    const r3 = await job(at('2030-02-01T00:00:00Z')).runOnce(t1);
    assert.deepEqual([r3.marked, r3.emitted], [1, [b]]);
    const evs = await events(all);
    assert.deepEqual(evs.map((e) => e.batchId), [a, b]);
    // lô không bị đụng tới (metadata bất biến, version giữ nguyên)
    assert.equal((await api.get('/v1/batches/' + a)).body.version, 1);
  });

  it('mỗi tenant theo timezone riêng; tenant không ACTIVE bị bỏ qua tới khi bật lại', async () => {
    const api2 = await h.client({ appCode: 'canteen', tenantCode: 't2' });
    const api3 = await h.client({ appCode: 'shop', tenantCode: 't3' });
    const t2 = await h.tenantId('t2');
    const t3 = await h.tenantId('t3');
    await h.query("UPDATE tenants SET timezone = 'UTC' WHERE id = $1", [t2]);
    const w2 = (await api2.post('/v1/warehouses', { code: 'W1', name: 'Kho', warehouseType: 'CENTRAL' })).body.id;
    const w3 = (await api3.post('/v1/warehouses', { code: 'W1', name: 'Kho', warehouseType: 'CENTRAL' })).body.id;
    const utcBatch = await receive(api2, w2, await newItem(api2), '3', 'U', '2031-03-01');
    const vnBatch = await receive(api3, w3, await newItem(api3), '3', 'V', '2031-03-01');
    await h.query("UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1", [t3]);

    // 02/03 01:00 giờ VN nhưng vẫn 01/03 ở UTC; t3 (VN) đang SUSPENDED
    let r = await job(at('2031-03-01T18:00:00Z')).runOnce();
    assert.ok(!r.emitted.includes(utcBatch) && !r.emitted.includes(vnBatch));
    await h.query("UPDATE tenants SET status = 'ACTIVE' WHERE id = $1", [t3]);
    r = await job(at('2031-03-01T18:00:00Z')).runOnce();
    assert.ok(r.emitted.includes(vnBatch) && !r.emitted.includes(utcBatch));
    r = await job(at('2031-03-02T00:00:01Z')).runOnce();
    assert.ok(r.emitted.includes(utcBatch) && !r.emitted.includes(vnBatch));
    const evs = await events([utcBatch, vnBatch]);
    assert.deepEqual(evs.map((e) => [e.batchId, e.tenantId, e.data.detectedOn]), [[vnBatch, t3, '2031-03-02'], [utcBatch, t2, '2031-03-02']]);
  });

  it('2 worker song song (batch nhỏ): mỗi lô hết hạn phát đúng 1 event', async () => {
    const t1 = await h.tenantId('t1');
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await receive(api, w1, await newItem(), '1', 'P' + i, '2032-05-0' + ((i % 9) + 1)));
    const clock = at('2032-06-01T00:00:00Z');
    const [x, y] = await Promise.all([job(clock, 3).runOnce(t1), job(clock, 3).runOnce(t1)]);
    assert.deepEqual([x.failed, y.failed], [[], []]);
    const emitted = [...x.emitted, ...y.emitted];
    assert.equal(new Set(emitted).size, emitted.length, 'không lô nào bị 2 worker phát');
    assert.deepEqual(emitted.filter((id) => ids.includes(id)).sort(), [...ids].sort());
    const ev = await h.query("SELECT aggregate_id, count(*)::int AS n FROM outbox_events WHERE event_type = 'inventory.batch.expired' AND aggregate_id = ANY($1::uuid[]) GROUP BY 1", [ids]);
    assert.equal(ev.length, ids.length);
    assert.ok(ev.every((e) => e.n === 1));
  });
});
