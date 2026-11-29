import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-05 Reservation: TEST_STRATEGY case 3, 4 (phần confirm sau hạn), 9 + I-06 + ownership. */
describe('reservation (P2-05)', () => {
  let h: Harness;
  let api: Api;
  let other: Api;
  let w1: string;
  let w2: string;
  let seq = 0;

  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'R' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (line: Record<string, unknown>, warehouseId = w1) => {
    const r = await api.post('/v1/stock/imports', { warehouseId, lines: [line] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const avail = async (itemId: string, warehouseId = w1) => {
    const r = await api.post('/v1/stock/availability', { warehouseId, items: [{ itemId }] });
    const d = r.body.data[0];
    return [d.onHand, d.reserved, d.available] as string[];
  };
  const reserve = async (body: Record<string, unknown>, client = api) => client.post('/v1/reservations', { warehouseId: w1, ...body });
  const serial = async (itemId: string, serialNumber: string) => (await api.get('/v1/serials?itemId=' + itemId + '&serialNumber=' + serialNumber)).body.data[0];
  const reconcile = () => new ReconciliationService(h.created.db).run();

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    other = await h.client({ appCode: 'retail', tenantCode: 't1', allWarehouses: true });
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).body.id;
  });
  after(async () => h?.close());

  it('giữ hàng QUANTITY: reserved tăng, available giảm; case 3 xuất vượt available → 409 (available=6), DB không đổi; confirm → RESERVATION_ISSUE', async () => {
    const item = await newItem({ externalProductId: 'P-MILK' });
    await receive({ itemId: item, quantity: '10' });
    const r = await reserve({ externalRef: { type: 'order', id: 'O-1' }, lines: [{ externalProductId: 'P-MILK', quantity: '4' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, 'ACTIVE');
    assert.deepEqual(r.body.lines.map((l: any) => [l.lineNo, l.itemId, l.externalProductId, l.warehouseId, l.batchId, l.quantity]), [[1, item, 'P-MILK', w1, null, '4']]);
    const ttl = (Date.parse(r.body.expiresAt) - Date.parse(r.body.createdAt)) / 1000;
    assert.ok(ttl > 890 && ttl <= 900, String(ttl));
    assert.deepEqual(await avail(item), ['10', '4', '6']);

    const over = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '7' }] });
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, 'INSUFFICIENT_STOCK');
    assert.equal(over.body.error.details.lines[0].available, '6');
    const overReserve = await reserve({ lines: [{ itemId: item, quantity: '7' }] });
    assert.equal(overReserve.body.error.code, 'INSUFFICIENT_STOCK');
    assert.deepEqual(await avail(item), ['10', '4', '6']);
    assert.equal((await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '6' }] })).status, 201);
    assert.deepEqual(await avail(item), ['4', '4', '0']);

    const get = await api.get('/v1/reservations/' + r.body.id);
    assert.equal(get.status, 200);
    assert.deepEqual(get.body, r.body);

    const c = await api.post('/v1/reservations/' + r.body.id + '/confirm', {}, 'confirm-' + r.body.id);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.reservation.status, 'CONFIRMED');
    assert.equal(c.body.reservation.confirmedDocumentId, c.body.document.id);
    assert.equal(c.body.document.type, 'RESERVATION_ISSUE');
    assert.deepEqual(c.body.document.externalRef, { type: 'order', id: 'O-1' });
    assert.deepEqual(c.body.movements.map((m: any) => [m.movementType, m.quantity, m.onHandAfter]), [['OUT', '-4', '0']]);
    assert.deepEqual(await avail(item), ['0', '0', '0']);
    // retry cùng key → replay; key khác → RESERVATION_NOT_ACTIVE
    const replay = await api.post('/v1/reservations/' + r.body.id + '/confirm', {}, 'confirm-' + r.body.id);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.body.document.id, c.body.document.id);
    const again = await api.post('/v1/reservations/' + r.body.id + '/confirm', {});
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'RESERVATION_NOT_ACTIVE');
    const rel = await api.post('/v1/reservations/' + r.body.id + '/release', { reason: 'late' });
    assert.equal(rel.body.error.code, 'RESERVATION_NOT_ACTIVE');
    const doc = (await api.get('/v1/documents/' + c.body.document.id)).body;
    assert.equal(doc.type ?? doc.documentType, 'RESERVATION_ISSUE');
    const events = await h.query("SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq", [r.body.id]);
    assert.deepEqual(events.map((e) => e.event_type), ['inventory.reservation.created', 'inventory.reservation.confirmed']);
    const list = await api.get('/v1/reservations?externalRefType=order&externalRefId=O-1');
    assert.deepEqual(list.body.data.map((x: any) => x.id), [r.body.id]);
  });

  it('release trả hàng về; TTL: mặc định tenant, vượt tối đa → 400; confirm sau hạn (job chưa chạy) → RESERVATION_EXPIRED', async () => {
    const item = await newItem();
    await receive({ itemId: item, quantity: '5' });
    const r = await reserve({ lines: [{ itemId: item, quantity: '2' }] });
    assert.deepEqual(await avail(item), ['5', '2', '3']);
    const missing = await api.post('/v1/reservations/' + r.body.id + '/release', {});
    assert.equal(missing.status, 400);
    const rel = await api.post('/v1/reservations/' + r.body.id + '/release', { reason: 'CART_ABANDONED' });
    assert.equal(rel.status, 200, JSON.stringify(rel.body));
    assert.deepEqual([rel.body.status, rel.body.releasedReason], ['RELEASED', 'CART_ABANDONED']);
    assert.ok(rel.body.closedAt);
    assert.deepEqual(await avail(item), ['5', '0', '5']);

    const tooLong = await reserve({ ttlSeconds: 86401, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(tooLong.status, 400);
    await h.query(`UPDATE tenants SET settings = settings || '{"reservationDefaultTtlSeconds": 120}' WHERE id = $1`, [api.tenantId]);
    const def = await reserve({ lines: [{ itemId: item, quantity: '1' }] });
    const ttl = (Date.parse(def.body.expiresAt) - Date.parse(def.body.createdAt)) / 1000;
    assert.ok(ttl > 110 && ttl <= 120, String(ttl));

    const short = await reserve({ ttlSeconds: 1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(short.status, 201);
    await new Promise((res) => setTimeout(res, 1100));
    const late = await api.post('/v1/reservations/' + short.body.id + '/confirm', {});
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, 'RESERVATION_EXPIRED');
    // vẫn ACTIVE (job P2-06 chuyển EXPIRED); release được để trả hàng
    assert.equal((await api.get('/v1/reservations/' + short.body.id)).body.status, 'ACTIVE');
    assert.equal((await api.post('/v1/reservations/' + short.body.id + '/release', { reason: 'EXPIRED' })).status, 200);
    assert.deepEqual(await avail(item), ['5', '1', '4']);
  });

  it('ownership + quyền: app khác → 404; không có RESERVE trên kho → 403; không có scope → 403', async () => {
    const item = await newItem({ externalProductId: 'P-OWN' });
    await receive({ itemId: item, quantity: '3' });
    const r = await reserve({ lines: [{ itemId: item, quantity: '1' }] });
    for (const [m, p, b] of [
      ['GET', '/v1/reservations/' + r.body.id],
      ['POST', '/v1/reservations/' + r.body.id + '/confirm', {}],
      ['POST', '/v1/reservations/' + r.body.id + '/release', { reason: 'x' }],
    ] as [string, string, unknown?][]) {
      const res = await other.req(m, p, { body: b });
      assert.equal(res.status, 404, m + ' ' + p + ' ' + JSON.stringify(res.body));
    }
    assert.deepEqual((await other.get('/v1/reservations')).body.data, []);

    const vending = await h.client({ appCode: 'vending', tenantCode: 't1' });
    await h.admin.grantWarehouse({ appCode: 'vending', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ', 'WRITE'] });
    const denied = await vending.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.details.permission, 'RESERVE');
    const noScope = await h.client({ appCode: 'kiosk', tenantCode: 't1', allWarehouses: true, scopes: ['stock:read', 'stock:write'] });
    const scoped = await noScope.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(scoped.status, 403);
    assert.equal(scoped.body.error.code, 'SCOPE_MISSING');
  });

  it('item BATCH: giữ theo FEFO đúng lô; xuất tự phân bổ bỏ qua phần đã giữ; confirm xuất đúng lô đã giữ', async () => {
    const item = await newItem({ trackingType: 'BATCH' });
    const a = await receive({ itemId: item, quantity: '5', batch: { batchNumber: 'A', expiresOn: '2099-01-01' } });
    const b = await receive({ itemId: item, quantity: '5', batch: { batchNumber: 'B', expiresOn: '2099-06-01' } });
    const batchA = a.movements[0].batchId;
    const batchB = b.movements[0].batchId;
    const r = await reserve({ lines: [{ itemId: item, quantity: '7' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.lines.map((l: any) => [l.batchId, l.quantity]), [[batchA, '5'], [batchB, '2']]);
    // FEFO cho đơn khác: A đã giữ hết → lấy B
    const ex = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2' }] });
    assert.equal(ex.status, 201, JSON.stringify(ex.body));
    assert.deepEqual(ex.body.movements.map((m: any) => [m.batchId, m.quantity]), [[batchB, '-2']]);
    const manual = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: batchA }] });
    assert.equal(manual.body.error.code, 'INSUFFICIENT_STOCK');
    const c = await api.post('/v1/reservations/' + r.body.id + '/confirm', { note: 'giao đơn' });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.deepEqual(c.body.movements.map((m: any) => [m.batchId, m.quantity]), [[batchA, '-5'], [batchB, '-2']]);
    assert.deepEqual(await avail(item), ['1', '0', '1']);
  });

  it('item SERIAL: serial → RESERVED; xuất serial đang giữ → SERIAL_ALREADY_RESERVED; confirm → ISSUED; release → IN_STOCK', async () => {
    const item = await newItem({ trackingType: 'SERIAL' });
    await receive({ itemId: item, quantity: '3', serials: ['S1', 'S2', 'S3'] });
    const r = await reserve({ lines: [{ itemId: item, quantity: '2', serials: ['S2', 'S1'] }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.lines[0].serials, ['S1', 'S2']);
    assert.equal((await serial(item, 'S1')).status, 'RESERVED');
    assert.deepEqual(await avail(item), ['3', '2', '1']);
    const ex = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['S1'] }] });
    assert.equal(ex.status, 409);
    assert.equal(ex.body.error.code, 'SERIAL_ALREADY_RESERVED');
    const dup = await reserve({ lines: [{ itemId: item, quantity: '1', serials: ['S2'] }] });
    assert.equal(dup.body.error.code, 'SERIAL_ALREADY_RESERVED');
    const elsewhere = await reserve({ warehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['S3'] }] });
    assert.equal(elsewhere.body.error.code, 'SERIAL_NOT_IN_WAREHOUSE');
    assert.equal((await reconcile()).status, 'PASSED');

    const c = await api.post('/v1/reservations/' + r.body.id + '/confirm', {});
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.deepEqual(c.body.movements[0].serials.sort(), ['S1', 'S2']);
    assert.equal((await serial(item, 'S1')).status, 'ISSUED');
    assert.deepEqual(await avail(item), ['1', '0', '1']);

    const r2 = await reserve({ lines: [{ itemId: item, quantity: '1', serials: ['S3'] }] });
    assert.equal((await api.post('/v1/reservations/' + r2.body.id + '/release', { reason: 'x' })).status, 200);
    assert.equal((await serial(item, 'S3')).status, 'IN_STOCK');
    assert.deepEqual((await api.get('/v1/reservations/' + r2.body.id)).body.lines[0].serials, ['S3']);
    const res = await reconcile();
    assert.equal(res.status, 'PASSED', JSON.stringify(res.issues));
  });

  it('item BATCH_SERIAL: lô suy từ serial, confirm xuất đúng lô', async () => {
    const item = await newItem({ trackingType: 'BATCH_SERIAL' });
    const l1 = await receive({ itemId: item, quantity: '2', batch: { batchNumber: 'L1' }, serials: ['X1', 'X2'] });
    const l2 = await receive({ itemId: item, quantity: '1', batch: { batchNumber: 'L2' }, serials: ['Y1'] });
    const r = await reserve({ lines: [{ itemId: item, quantity: '2', serials: ['X1', 'Y1'] }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(
      r.body.lines.map((l: any) => [l.batchId, l.quantity, l.serials]),
      [[l1.movements[0].batchId, '1', ['X1']], [l2.movements[0].batchId, '1', ['Y1']]],
    );
    const c = await api.post('/v1/reservations/' + r.body.id + '/confirm', {});
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.deepEqual(c.body.movements.map((m: any) => [m.batchId, m.serials]), [[l1.movements[0].batchId, ['X1']], [l2.movements[0].batchId, ['Y1']]]);
    assert.equal((await reconcile()).status, 'PASSED');
  });

  it('case 9: hai reservation song song cùng serial → 1 ACTIVE, 1 SERIAL_ALREADY_RESERVED; partial unique index chặn insert trực tiếp', async () => {
    const item = await newItem({ trackingType: 'SERIAL' });
    await receive({ itemId: item, quantity: '1', serials: ['HOT'] });
    const results = await Promise.all(Array.from({ length: 6 }, () => reserve({ lines: [{ itemId: item, quantity: '1', serials: ['HOT'] }] })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409]);
    for (const r of results.filter((x) => x.status === 409)) assert.equal(r.body.error.code, 'SERIAL_ALREADY_RESERVED');
    const winner = results.find((r) => r.status === 201)!;
    const [link] = await h.query('SELECT rs.tenant_id, rs.serial_id FROM stock_reservation_serials rs JOIN stock_reservation_lines l ON l.id = rs.reservation_line_id WHERE l.reservation_id = $1', [winner.body.id]);
    const other = (await h.query('SELECT id FROM stock_reservation_lines WHERE item_id <> $1 LIMIT 1', [item]))[0].id;
    await assert.rejects(
      h.query('INSERT INTO stock_reservation_serials (tenant_id, reservation_line_id, serial_id) VALUES ($1, $2, $3)', [link.tenant_id, other, link.serial_id]),
      /uq_serial_single_active_reservation/,
    );
  });

  it('concurrency: 10 reservation song song tranh tồn cuối 3 → đúng 3 thành công, reserved = 3 ≤ onHand; reconcile R3 bắt lệch', async () => {
    const item = await newItem();
    await receive({ itemId: item, quantity: '3' });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? other : api).post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] })));
    assert.equal(results.filter((r) => r.status === 201).length, 3, JSON.stringify(results.filter((r) => r.status !== 201 && r.status !== 409).map((r) => r.body)));
    for (const r of results.filter((x) => x.status !== 201)) assert.equal(r.body.error.code, 'INSUFFICIENT_STOCK');
    assert.deepEqual(await avail(item), ['3', '3', '0']);
    assert.equal((await reconcile()).status, 'PASSED');

    await h.query('UPDATE stock_balances SET reserved = 2 WHERE item_id = $1', [item]);
    const bad = await reconcile();
    assert.equal(bad.status, 'FAILED');
    assert.deepEqual(bad.issues.map((i) => [i.issueType, i.expected, i.actual]), [['RESERVED_MISMATCH', '3', '2']]);
    await h.query('UPDATE stock_balances SET reserved = 3 WHERE item_id = $1', [item]);
  });

  it('idempotency: tạo lại cùng key → replay, không giữ thêm', async () => {
    const item = await newItem();
    await receive({ itemId: item, quantity: '5' });
    const body = { warehouseId: w1, lines: [{ itemId: item, quantity: '2' }] };
    const a = await api.post('/v1/reservations', body, 'res-key-1');
    const b = await api.post('/v1/reservations', body, 'res-key-1');
    assert.equal(b.headers.get('idempotent-replayed'), 'true');
    assert.equal(b.body.id, a.body.id);
    assert.deepEqual(await avail(item), ['5', '2', '3']);
  });
});
