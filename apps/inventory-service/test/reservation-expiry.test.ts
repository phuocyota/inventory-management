import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { ReservationExpiryJob } from '../src/infrastructure/jobs/reservation-expiry.job.js';
import { FakeClock } from './support/clock.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-06 job hết hạn reservation: TEST_STRATEGY case 4 (FakeClock), 2 worker không xử lý trùng, tranh chấp với release. */
describe('reservation expiry job (P2-06)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let seq = 0;

  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'E' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (line: Record<string, unknown>) => {
    const r = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [line] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const avail = async (itemId: string) => {
    const d = (await api.post('/v1/stock/availability', { warehouseId: w1, items: [{ itemId }] })).body.data[0];
    return [d.onHand, d.reserved, d.available] as string[];
  };
  const reserve = async (body: Record<string, unknown>) => {
    const r = await api.post('/v1/reservations', { warehouseId: w1, ...body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const job = (clock: FakeClock, batchSize?: number) => new ReservationExpiryJob(h.created.db, { clock, batchSize });
  const later = (s: number) => new FakeClock().advance(s * 1000);
  const expiredEvents = async (id: string) =>
    (await h.query("SELECT payload FROM outbox_events WHERE event_type = 'inventory.reservation.expired' AND aggregate_id = $1", [id])).map((r) => r.payload);
  const reconcile = () => new ReconciliationService(h.created.db).run();

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
  });
  after(async () => h?.close());

  it('case 4: chưa tới hạn → giữ nguyên; quá hạn → EXPIRED, reserved giảm, 1 event + audit; chạy lại không làm gì; confirm/release sau đó → RESERVATION_NOT_ACTIVE', async () => {
    const item = await newItem();
    await receive({ itemId: item, quantity: '10' });
    const short = await reserve({ ttlSeconds: 60, externalRef: { type: 'order', id: 'O-EXP' }, lines: [{ itemId: item, quantity: '3' }] });
    const long = await reserve({ ttlSeconds: 3600, lines: [{ itemId: item, quantity: '2' }] });
    assert.deepEqual(await avail(item), ['10', '5', '5']);

    const early = await job(later(30)).runOnce();
    assert.deepEqual(early.expired, []);
    assert.equal((await api.get('/v1/reservations/' + short.id)).body.status, 'ACTIVE');

    const clock = later(61);
    const r = await job(clock).runOnce();
    assert.deepEqual(r.expired, [short.id]);
    assert.deepEqual(r.failed, []);
    const got = (await api.get('/v1/reservations/' + short.id)).body;
    assert.equal(got.status, 'EXPIRED');
    assert.equal(got.closedAt, clock.now().toISOString());
    assert.equal(got.releasedReason, null);
    assert.equal((await api.get('/v1/reservations/' + long.id)).body.status, 'ACTIVE');
    assert.deepEqual(await avail(item), ['10', '2', '8']);

    const events = await expiredEvents(short.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'inventory.reservation.expired');
    assert.equal(events[0].data.status, 'EXPIRED');
    assert.deepEqual(events[0].data.externalRef, { type: 'order', id: 'O-EXP' });
    const audit = await h.query("SELECT actor, application_id FROM audit_logs WHERE action = 'reservation.expired' AND resource_id = $1", [short.id]);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor, 'system:reservation-expiry');

    const again = await job(clock).runOnce();
    assert.deepEqual([again.scanned, again.expired.length], [0, 0]);
    for (const p of ['/confirm', '/release']) {
      const res = await api.post('/v1/reservations/' + short.id + p, p === '/release' ? { reason: 'x' } : {});
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, 'RESERVATION_NOT_ACTIVE');
    }
    assert.equal((await api.post('/v1/reservations/' + long.id + '/release', { reason: 'done' })).status, 200);
    assert.equal((await reconcile()).status, 'PASSED');
  });

  it('SERIAL + BATCH: hết hạn trả serial RESERVED → IN_STOCK và reserved của đúng lô; serial xuất lại được', async () => {
    const sItem = await newItem({ trackingType: 'SERIAL' });
    await receive({ itemId: sItem, quantity: '2', serials: ['Z1', 'Z2'] });
    const bItem = await newItem({ trackingType: 'BATCH' });
    await receive({ itemId: bItem, quantity: '5', batch: { batchNumber: 'A', expiresOn: '2099-01-01' } });
    await receive({ itemId: bItem, quantity: '5', batch: { batchNumber: 'B', expiresOn: '2099-06-01' } });
    const res = await reserve({ ttlSeconds: 5, lines: [{ itemId: sItem, quantity: '1', serials: ['Z1'] }, { itemId: bItem, quantity: '7' }] });
    assert.equal(res.lines.length, 3);
    const serialStatus = async () => (await api.get('/v1/serials?itemId=' + sItem + '&serialNumber=Z1')).body.data[0].status;
    assert.equal(await serialStatus(), 'RESERVED');

    const r = await job(later(10)).runOnce();
    assert.ok(r.expired.includes(res.id));
    assert.equal(await serialStatus(), 'IN_STOCK');
    assert.deepEqual(await avail(bItem), ['10', '0', '10']);
    const links = await h.query('SELECT count(*)::int AS n FROM stock_reservation_serials WHERE active');
    assert.equal(links[0].n, 0);
    const ex = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: sItem, quantity: '1', serials: ['Z1'] }] });
    assert.equal(ex.status, 201, JSON.stringify(ex.body));
    assert.equal((await reconcile()).status, 'PASSED');
  });

  it('2 worker song song (batch nhỏ, nhiều lượt): mỗi reservation hết hạn đúng 1 lần, không trùng event', async () => {
    const item = await newItem();
    await receive({ itemId: item, quantity: '100' });
    const ids: string[] = [];
    for (let i = 0; i < 24; i++) ids.push((await reserve({ ttlSeconds: 1, lines: [{ itemId: item, quantity: '2' }] })).id);
    assert.deepEqual(await avail(item), ['100', '48', '52']);

    const clock = later(5);
    const workers = [job(clock, 5), job(clock, 5)];
    const expired: string[][] = [[], []];
    for (let round = 0; round < 20; round++) {
      const rs = await Promise.all(workers.map((w) => w.runOnce()));
      rs.forEach((r, i) => {
        assert.deepEqual(r.failed, []);
        expired[i]!.push(...r.expired);
      });
      if (rs.every((r) => r.scanned === 0)) break;
    }
    const all = [...expired[0]!, ...expired[1]!];
    assert.equal(new Set(all).size, all.length, 'không reservation nào bị 2 worker xử lý');
    assert.deepEqual([...all].sort(), [...ids].sort());
    const ev = await h.query("SELECT aggregate_id, count(*)::int AS n FROM outbox_events WHERE event_type = 'inventory.reservation.expired' AND aggregate_id = ANY($1::uuid[]) GROUP BY 1", [ids]);
    assert.equal(ev.length, ids.length);
    assert.ok(ev.every((e) => e.n === 1));
    assert.deepEqual(await avail(item), ['100', '0', '100']);
    assert.equal((await reconcile()).status, 'PASSED');
  });

  it('tranh chấp release (API) với job: đúng một bên thắng, tồn nhất quán', async () => {
    const item = await newItem();
    await receive({ itemId: item, quantity: '20' });
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await reserve({ ttlSeconds: 1, lines: [{ itemId: item, quantity: '1' }] })).id);
    const clock = later(5);
    const [jobResult, ...releases] = await Promise.all([job(clock).runOnce(), ...ids.map((id) => api.post('/v1/reservations/' + id + '/release', { reason: 'race' }))]);
    assert.deepEqual(jobResult.failed, []);
    for (const [i, rel] of releases.entries()) {
      const byJob = jobResult.expired.includes(ids[i]!);
      if (byJob) assert.equal(rel.body.error?.code, 'RESERVATION_NOT_ACTIVE', JSON.stringify(rel.body));
      else assert.equal(rel.status, 200, JSON.stringify(rel.body));
      const status = (await api.get('/v1/reservations/' + ids[i])).body.status;
      assert.equal(status, byJob ? 'EXPIRED' : 'RELEASED');
    }
    assert.deepEqual(await avail(item), ['20', '0', '20']);
    assert.equal((await reconcile()).status, 'PASSED');
  });
});
