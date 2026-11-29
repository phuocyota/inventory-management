import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-07 Warehouse locations: CRUD cây location, location trong balances/movements/serials, location_required, chuyển nội kho. */
describe('warehouse locations (P2-07)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let w2: string;
  let seq = 0;

  const day = (offset: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'L' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const newLoc = async (warehouseId: string, body: Record<string, unknown>) => {
    const r = await api.post('/v1/warehouses/' + warehouseId + '/locations', { locationType: 'BIN', ...body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body as { id: string; path: string; version: number };
  };
  const ok = (r: { status: number; body: unknown }, status = 201) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as any;
  };
  const fail = (r: { status: number; body: any }, status: number, code: string) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    assert.equal(r.body.error.code, code, JSON.stringify(r.body));
    return r.body.error;
  };
  const byLocation = async (itemId: string, warehouseId = w1) => {
    const r = ok(await api.get('/v1/stock/balances?warehouseId=' + warehouseId + '&itemId=' + itemId), 200);
    const out: Record<string, string> = {};
    for (const b of r.data) {
      const k = (b.location?.code ?? '-') + (b.batch ? '/' + b.batch.batchNumber : '');
      out[k] = b.onHand;
    }
    return out;
  };

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = ok(await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).id;
    w2 = ok(await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).id;
  });
  after(async () => h?.close());

  it('CRUD: path theo cha, trùng mã 409, cha khác kho 404, lọc root/parent/pathPrefix, PATCH version', async () => {
    const zone = await newLoc(w1, { code: 'Z', locationType: 'ZONE', name: 'Zone' });
    const bin = await newLoc(w1, { code: 'Z-01', parentLocationId: zone.id });
    assert.equal(zone.path, 'Z');
    assert.equal(bin.path, 'Z/Z-01');
    fail(await api.post('/v1/warehouses/' + w1 + '/locations', { code: 'Z', locationType: 'ZONE' }), 409, 'ALREADY_EXISTS');
    // cùng mã ở kho khác được; cha thuộc kho khác → 404
    await newLoc(w2, { code: 'Z' });
    fail(await api.post('/v1/warehouses/' + w2 + '/locations', { code: 'X1', locationType: 'BIN', parentLocationId: zone.id }), 404, 'NOT_FOUND');
    fail(await api.post('/v1/warehouses/' + w1 + '/locations', { code: 'a/b', locationType: 'BIN' }), 400, 'VALIDATION_FAILED');
    const roots = ok(await api.get('/v1/warehouses/' + w1 + '/locations?rootOnly=true'), 200);
    assert.deepEqual(roots.data.map((l: any) => l.code), ['Z']);
    const children = ok(await api.get('/v1/warehouses/' + w1 + '/locations?parentLocationId=' + zone.id), 200);
    assert.deepEqual(children.data.map((l: any) => l.code), ['Z-01']);
    const prefixed = ok(await api.get('/v1/warehouses/' + w1 + '/locations?pathPrefix=Z/'), 200);
    assert.deepEqual(prefixed.data.map((l: any) => l.path), ['Z/Z-01']);
    fail(await api.get('/v1/warehouses/' + w2 + '/locations/' + bin.id), 404, 'NOT_FOUND');
    const got = ok(await api.get('/v1/warehouses/' + w1 + '/locations/' + bin.id), 200);
    assert.deepEqual([got.locationType, got.isPickable, got.status, got.parentLocationId], ['BIN', true, 'ACTIVE', zone.id]);
    const upd = ok(await api.patch('/v1/warehouses/' + w1 + '/locations/' + bin.id, { version: 1, name: 'Bin 1' }), 200);
    assert.deepEqual([upd.name, upd.version], ['Bin 1', 2]);
    fail(await api.patch('/v1/warehouses/' + w1 + '/locations/' + bin.id, { version: 1, name: 'x' }), 409, 'VERSION_CONFLICT');
    const wh = ok(await api.get('/v1/warehouses/' + w1), 200);
    assert.equal(wh.locationRequired, false);
  });

  it('nhập/xuất theo location: balance + movement + dòng chứng từ có location; không lấy chéo location; chỉ nhập vào lá; đảo chứng từ', async () => {
    const item = await newItem();
    const parent = await newLoc(w1, { code: 'P', locationType: 'RACK' });
    const a = await newLoc(w1, { code: 'P-A', parentLocationId: parent.id });
    const b = await newLoc(w1, { code: 'B' });
    const other = await newLoc(w2, { code: 'O' });
    const imp = ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '5', locationId: a.id }, { itemId: item, quantity: '2' }] }));
    assert.deepEqual(imp.movements.map((m: any) => m.locationId), [a.id, null]);
    assert.deepEqual(await byLocation(item), { 'P-A': '5', '-': '2' });
    const doc = ok(await api.get('/v1/documents/' + imp.document.id), 200);
    assert.deepEqual([doc.lines[0].targetLocationId, doc.lines[0].sourceLocationId, doc.movements[0].locationId], [a.id, null, a.id]);
    // location kho khác / không phải lá / thêm con vào location có tồn
    fail(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: other.id }] }), 404, 'NOT_FOUND');
    fail(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: parent.id }] }), 409, 'LOCATION_NOT_LEAF');
    fail(await api.post('/v1/warehouses/' + w1 + '/locations', { code: 'P-A-1', locationType: 'SLOT', parentLocationId: a.id }), 409, 'LOCATION_HAS_STOCK');
    // xuất từ B (không có hàng) dù kho còn 7 → thiếu tại đúng location
    const err = fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: b.id }] }), 409, 'INSUFFICIENT_STOCK');
    assert.deepEqual([err.details.lines[0].locationId, err.details.lines[0].available], [b.id, '0']);
    const out = ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3', locationId: a.id }] }));
    assert.equal(out.movements[0].locationId, a.id);
    assert.deepEqual(await byLocation(item), { 'P-A': '2', '-': '2' });
    const ledger = ok(await api.get('/v1/ledger?locationId=' + a.id + '&itemId=' + item), 200);
    assert.deepEqual(ledger.data.map((m: any) => m.quantity), ['-3', '5']);
    // đảo phiếu xuất: hàng về đúng location
    ok(await api.post('/v1/documents/' + out.document.id + '/reverse', { reasonCode: 'WRONG' }));
    assert.deepEqual(await byLocation(item), { 'P-A': '5', '-': '2' });
    // điều chỉnh theo location
    ok(await api.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'COUNT', lines: [{ itemId: item, quantity: '1', direction: 'OUT', locationId: a.id }, { itemId: item, quantity: '4', direction: 'IN', locationId: b.id }] }));
    assert.deepEqual(await byLocation(item), { 'P-A': '4', B: '4', '-': '2' });
    const filtered = ok(await api.get('/v1/stock/balances?locationId=' + b.id), 200);
    assert.deepEqual([filtered.data.length, filtered.totals.onHand], [1, '4']);
  });

  it('chuyển nội kho giữa location (putaway từ không-location), cùng location → 400; chuyển khác kho kèm location đích', async () => {
    const item = await newItem();
    const a = await newLoc(w1, { code: 'TA' });
    const b = await newLoc(w1, { code: 'TB' });
    const o = await newLoc(w2, { code: 'TO' });
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '6' }] }));
    fail(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '1' }] }), 400, 'VALIDATION_FAILED');
    fail(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '1', sourceLocationId: a.id, targetLocationId: a.id }] }), 400, 'VALIDATION_FAILED');
    const put = ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '4', targetLocationId: a.id }] }));
    assert.deepEqual(put.movements.map((m: any) => [m.movementType, m.locationId]), [['TRANSFER_OUT', null], ['TRANSFER_IN', a.id]]);
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '1', sourceLocationId: a.id, targetLocationId: b.id }] }));
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '2', sourceLocationId: a.id, targetLocationId: o.id }] }));
    assert.deepEqual(await byLocation(item), { '-': '2', TA: '1', TB: '1' });
    assert.deepEqual(await byLocation(item, w2), { TO: '2' });
    // location đích phải thuộc kho đích
    fail(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '1', targetLocationId: b.id }] }), 404, 'NOT_FOUND');
  });

  it('trạng thái location: INACTIVE không nhận nhưng vẫn xuất; isPickable=false chặn ISSUE/giữ hàng, cho DISPOSAL/chuyển; ARCHIVED cần hết tồn + hết con', async () => {
    const item = await newItem();
    const z = await newLoc(w1, { code: 'SZ', locationType: 'ZONE' });
    const a = await newLoc(w1, { code: 'SA', parentLocationId: z.id });
    const q = await newLoc(w1, { code: 'SQ', isPickable: false });
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3', locationId: a.id }, { itemId: item, quantity: '3', locationId: q.id }] }));
    fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: q.id }] }), 409, 'LOCATION_NOT_PICKABLE');
    fail(await api.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: q.id }] }), 409, 'LOCATION_NOT_PICKABLE');
    ok(await api.post('/v1/stock/exports', { type: 'DISPOSAL', reasonCode: 'DAMAGED', warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: q.id }] }));
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '2', sourceLocationId: q.id, targetLocationId: a.id }] }));
    let cur = ok(await api.get('/v1/warehouses/' + w1 + '/locations/' + a.id), 200);
    cur = ok(await api.patch('/v1/warehouses/' + w1 + '/locations/' + a.id, { version: cur.version, status: 'INACTIVE' }), 200);
    fail(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: a.id }] }), 409, 'LOCATION_NOT_ACTIVE');
    fail(await api.patch('/v1/warehouses/' + w1 + '/locations/' + a.id, { version: cur.version, status: 'ARCHIVED' }), 409, 'LOCATION_HAS_STOCK');
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '5', locationId: a.id }] }));
    const zc = ok(await api.get('/v1/warehouses/' + w1 + '/locations/' + z.id), 200);
    fail(await api.patch('/v1/warehouses/' + w1 + '/locations/' + z.id, { version: zc.version, status: 'ARCHIVED' }), 409, 'ARCHIVE_NOT_ALLOWED');
    const arch = ok(await api.patch('/v1/warehouses/' + w1 + '/locations/' + a.id, { version: cur.version, status: 'ARCHIVED' }), 200);
    ok(await api.patch('/v1/warehouses/' + w1 + '/locations/' + z.id, { version: zc.version, status: 'ARCHIVED' }), 200);
    // con không mở lại được khi cha ARCHIVED; location ARCHIVED không dùng được
    fail(await api.patch('/v1/warehouses/' + w1 + '/locations/' + a.id, { version: arch.version, status: 'ACTIVE' }), 409, 'LOCATION_NOT_ACTIVE');
    fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: a.id }] }), 409, 'LOCATION_NOT_ACTIVE');
    // location lá có con ARCHIVED lại nhận hàng được (con ARCHIVED không tính)
    const zc2 = ok(await api.get('/v1/warehouses/' + w1 + '/locations/' + z.id), 200);
    fail(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: z.id }] }), 409, 'LOCATION_NOT_ACTIVE');
    assert.equal(zc2.status, 'ARCHIVED');
  });

  it('locationRequired: tạo kho bật cờ → dòng thiếu location 400; bật trên kho còn tồn không location → 409 cho tới khi putaway hết', async () => {
    const item = await newItem();
    const w3 = ok(await api.post('/v1/warehouses', { code: 'W3', name: 'Kho 3', warehouseType: 'STORE', locationRequired: true }));
    assert.equal(w3.locationRequired, true);
    const s1 = await newLoc(w3.id, { code: 'S1', locationType: 'SLOT' });
    const e = fail(await api.post('/v1/stock/imports', { warehouseId: w3.id, lines: [{ itemId: item, quantity: '1' }] }), 400, 'LOCATION_REQUIRED');
    assert.equal(e.details.warehouseId, w3.id);
    ok(await api.post('/v1/stock/imports', { warehouseId: w3.id, lines: [{ itemId: item, quantity: '1', locationId: s1.id }] }));
    // chuyển vào kho bắt buộc location mà không chỉ location đích → 400
    ok(await api.post('/v1/stock/imports', { warehouseId: w2, lines: [{ itemId: item, quantity: '3' }] }));
    fail(await api.post('/v1/stock/transfers', { sourceWarehouseId: w2, targetWarehouseId: w3.id, lines: [{ itemId: item, quantity: '1' }] }), 400, 'LOCATION_REQUIRED');

    const w2row = ok(await api.get('/v1/warehouses/' + w2), 200);
    fail(await api.patch('/v1/warehouses/' + w2, { version: w2row.version, locationRequired: true }), 409, 'UNLOCATED_STOCK_EXISTS');
    const bal = ok(await api.get('/v1/stock/balances?warehouseId=' + w2), 200);
    const slot = await newLoc(w2, { code: 'PUT' });
    const unlocated = bal.data.filter((b: any) => b.locationId === null);
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w2, targetWarehouseId: w2, lines: unlocated.map((b: any) => ({ itemId: b.itemId, quantity: b.onHand, targetLocationId: slot.id })) }));
    const upd = ok(await api.patch('/v1/warehouses/' + w2, { version: w2row.version, locationRequired: true }), 200);
    assert.equal(upd.locationRequired, true);
  });

  it('lô theo location: FEFO chỉ trong location của dòng; allocations tường minh kiểm tồn tại location', async () => {
    const item = await newItem({ trackingType: 'BATCH' });
    const a = await newLoc(w1, { code: 'BA' });
    const b = await newLoc(w1, { code: 'BB' });
    ok(await api.post('/v1/stock/imports', {
      warehouseId: w1,
      lines: [
        { itemId: item, quantity: '5', locationId: a.id, batch: { batchNumber: 'LATE', expiresOn: day(30) } },
        { itemId: item, quantity: '5', locationId: b.id, batch: { batchNumber: 'EARLY', expiresOn: day(5) } },
      ],
    }));
    const out = ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', locationId: a.id }] }));
    assert.deepEqual([out.movements.length, out.movements[0].locationId], [1, a.id]);
    assert.deepEqual(await byLocation(item), { 'BA/LATE': '3', 'BB/EARLY': '5' });
    const short = fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4', locationId: a.id }] }), 409, 'INSUFFICIENT_STOCK');
    assert.deepEqual([short.details.lines[0].locationId, short.details.lines[0].available], [a.id, '3']);
    const early = ok(await api.get('/v1/batches?itemId=' + item + '&batchNumber=EARLY'), 200).data[0].id;
    fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: a.id, batchId: early }] }), 409, 'INSUFFICIENT_STOCK');
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: b.id, batchId: early }] }));
    // chuyển nội kho giữ nguyên lô
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '2', sourceLocationId: b.id, targetLocationId: a.id }] }));
    assert.deepEqual(await byLocation(item), { 'BA/LATE': '3', 'BB/EARLY': '2', 'BA/EARLY': '2' });
  });

  it('serial theo location: xuất sai location → SERIAL_NOT_IN_LOCATION; chuyển nội kho cập nhật location; reservation + confirm; đảo; reconcile PASSED', async () => {
    const item = await newItem({ trackingType: 'SERIAL' });
    const a = await newLoc(w1, { code: 'RA' });
    const b = await newLoc(w1, { code: 'RB' });
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3', serials: ['X1', 'X2', 'X3'], locationId: a.id }] }));
    const serialOf = async (sn: string) => ok(await api.get('/v1/serials?itemId=' + item + '&serialNumber=' + sn), 200).data[0];
    const x1 = await serialOf('X1');
    assert.equal(x1.locationId, a.id);
    const where = ok(await api.get('/v1/serials/' + x1.id + '/location'), 200);
    assert.deepEqual([where.warehouseId, where.locationId], [w1, a.id]);
    const e = fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['X1'], locationId: b.id }] }), 409, 'SERIAL_NOT_IN_LOCATION');
    assert.deepEqual([e.details.serials[0].locationId, e.details.serials[0].expectedLocationId], [a.id, b.id]);
    // không chỉ location cũng là "sai location" (serial đang ở RA)
    fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['X1'] }] }), 409, 'SERIAL_NOT_IN_LOCATION');
    const tr = ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '2', serials: ['X1', 'X2'], sourceLocationId: a.id, targetLocationId: b.id }] }));
    assert.equal((await serialOf('X1')).locationId, b.id);
    assert.deepEqual(
      ok(await api.get('/v1/serials?locationId=' + b.id), 200).data.map((s: any) => s.serialNumber).sort(),
      ['X1', 'X2'],
    );
    const res = ok(await api.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['X2'], locationId: b.id }] }));
    assert.equal(res.lines[0].locationId, b.id);
    const conf = ok(await api.post('/v1/reservations/' + res.id + '/confirm', {}), 200);
    assert.deepEqual([conf.movements[0].locationId, conf.movements[0].serials], [b.id, ['X2']]);
    assert.equal((await serialOf('X2')).locationId, null);
    // đảo chuyển nội kho: X2 đã bán → không đảo được; đảo phiếu RESERVATION_ISSUE trước rồi đảo chuyển
    fail(await api.post('/v1/documents/' + tr.document.id + '/reverse', { reasonCode: 'X' }), 409, 'SERIAL_NOT_AVAILABLE');
    ok(await api.post('/v1/documents/' + conf.document.id + '/reverse', { reasonCode: 'X' }));
    assert.equal((await serialOf('X2')).locationId, b.id);
    ok(await api.post('/v1/documents/' + tr.document.id + '/reverse', { reasonCode: 'X' }));
    assert.deepEqual([(await serialOf('X1')).locationId, (await serialOf('X2')).locationId], [a.id, a.id]);
    assert.deepEqual(await byLocation(item), { RA: '3' });

    const run = await new ReconciliationService(h.created.db).run();
    assert.equal(run.status, 'PASSED', JSON.stringify(run.issues));
    // R5 phát hiện serial lệch location so với lịch sử
    await h.query('UPDATE inventory_serials SET location_id = $1 WHERE id = $2', [b.id, x1.id]);
    const bad = await new ReconciliationService(h.created.db).run();
    assert.ok(bad.issues.some((i) => i.issueType === 'ORPHAN_SERIAL_STATE' && i.serialId === x1.id), JSON.stringify(bad.issues));
  });

  it('FK 3 cột: DB chặn balance gắn location của kho khác', async () => {
    const item = await newItem();
    const other = await newLoc(w2, { code: 'FK' });
    const t = await h.tenantId('t1');
    await assert.rejects(
      h.query('INSERT INTO stock_balances (id, tenant_id, warehouse_id, location_id, item_id) VALUES (gen_random_uuid(), $1, $2, $3, $4)', [t, w1, other.id, item]),
      /foreign key/,
    );
  });
});
