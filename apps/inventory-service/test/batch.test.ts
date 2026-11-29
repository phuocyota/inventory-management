import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-01 Batch + P2-02 Allocation FIFO/FEFO/MANUAL. */
describe('batch tracking + allocation (P2-01, P2-02)', () => {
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
    const sku = 'B' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', trackingType: 'BATCH', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (itemId: string, quantity: string, batch: Record<string, unknown>, warehouseId = w1) => {
    const r = await api.post('/v1/stock/imports', { warehouseId, lines: [{ itemId, quantity, batch }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.movements[0].batchId as string;
  };
  const byBatch = async (itemId: string, warehouseId = w1) => {
    const r = await api.get('/v1/stock/balances?warehouseId=' + warehouseId + '&itemId=' + itemId + '&includeZero=true');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Object.fromEntries(r.body.data.map((b: any) => [b.batch.batchNumber, b.onHand])) as Record<string, string>;
  };

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).body.id;
  });
  after(async () => h?.close());

  it('nhập tạo lô, trả batchId; item lô thiếu batch → 400 BATCH_REQUIRED; item QUANTITY gửi batch → 400 TRACKING_TYPE_MISMATCH', async () => {
    const item = await newItem({ requireExpiryDate: true });
    const got = (await api.get('/v1/items/' + item)).body;
    assert.deepEqual([got.trackingType, got.allocationStrategy, got.requireExpiryDate], ['BATCH', 'FEFO', true]);
    const r = await api.post('/v1/stock/imports', {
      warehouseId: w1,
      supplierCode: 'NCC01',
      lines: [{ itemId: item, quantity: '10', batch: { batchNumber: 'L1', manufacturedOn: day(-3), expiresOn: day(10) } }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const batchId = r.body.movements[0].batchId;
    assert.ok(batchId);
    const b = (await api.get('/v1/batches/' + batchId)).body;
    assert.deepEqual([b.batchNumber, b.expiresOn, b.status, b.supplierCode, b.onHand, b.expired], ['L1', day(10), 'ACTIVE', 'NCC01', '10', false]);
    const doc = (await api.get('/v1/documents/' + r.body.document.id)).body;
    assert.equal(doc.lines[0].batchId, batchId);

    const missing = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, 'BATCH_REQUIRED');
    const noExpiry = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batch: { batchNumber: 'L2' } }] });
    assert.equal(noExpiry.body.error.code, 'EXPIRY_DATE_REQUIRED');
    assert.equal(noExpiry.body.error.details.lineNo, 1);
    const qtyItem = (await api.post('/v1/items', { sku: 'PLAIN', name: 'p', baseUnit: 'pcs' })).body.id;
    const mismatch = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: qtyItem, quantity: '1', batch: { batchNumber: 'X' } }] });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error.code, 'TRACKING_TYPE_MISMATCH');
    const bad = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batch: { batchNumber: 'L3', manufacturedOn: day(2), expiresOn: day(1) } }] });
    assert.equal(bad.status, 400);
  });

  it('BR-06: nhập lại cùng lô — bỏ trống ngày thì dùng lại, ngày khác → 409 BATCH_METADATA_CONFLICT; lô dùng chung giữa các kho', async () => {
    const item = await newItem();
    const id1 = await receive(item, '5', { batchNumber: 'L1', expiresOn: day(20) });
    const id2 = await receive(item, '3', { batchNumber: 'L1' }, w2);
    assert.equal(id1, id2);
    const conflict = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batch: { batchNumber: 'L1', expiresOn: day(21) } }] });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'BATCH_METADATA_CONFLICT');
    const viaId = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: id1 }] });
    assert.equal(viaId.status, 201);
    const b = (await api.get('/v1/batches/' + id1)).body;
    assert.equal(b.onHand, '9');
    assert.deepEqual(b.balances.map((x: any) => [x.warehouseId, x.onHand]).sort(), [[w1, '6'], [w2, '3']].sort());
    assert.equal((await h.query('SELECT count(*)::int AS n FROM inventory_batches WHERE item_id = $1', [item]))[0].n, 1);
  });

  it('BR-15: hạn mặc định = ngày sản xuất (hoặc ngày nhận) + defaultShelfLifeDays', async () => {
    const item = await newItem({ requireExpiryDate: true, defaultShelfLifeDays: 7 });
    const a = await receive(item, '1', { batchNumber: 'A' });
    const b = await receive(item, '1', { batchNumber: 'B', manufacturedOn: day(-2) });
    const tz = (await h.query("SELECT to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 7, 'YYYY-MM-DD') AS d"))[0].d;
    assert.equal((await api.get('/v1/batches/' + a)).body.expiresOn, tz);
    assert.equal((await api.get('/v1/batches/' + b)).body.expiresOn, day(5));
  });

  it('FEFO tự phân bổ: tách movement theo lô, hết hạn sớm trước, bỏ lô hết hạn và lô cách ly', async () => {
    const item = await newItem();
    await receive(item, '5', { batchNumber: 'LATE', expiresOn: day(30) });
    await receive(item, '2', { batchNumber: 'SOON', expiresOn: day(3) });
    await receive(item, '4', { batchNumber: 'EXPIRED', expiresOn: day(-1) });
    await receive(item, '3', { batchNumber: 'NOEXP' });
    const q = await receive(item, '9', { batchNumber: 'QUAR', expiresOn: day(1) });
    const qb = (await api.get('/v1/batches/' + q)).body;
    const patched = await api.patch('/v1/batches/' + q, { version: qb.version, status: 'QUARANTINE', reasonCode: 'QC' });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));

    const r = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '8' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.movements.length, 3);
    assert.deepEqual(await byBatch(item), { LATE: '0', SOON: '0', EXPIRED: '4', NOEXP: '2', QUAR: '9' });
    const doc = (await api.get('/v1/documents/' + r.body.document.id)).body;
    assert.equal(doc.lines.length, 1);
    assert.equal(doc.lines[0].batchId, null);

    // còn khả dụng hợp lệ = 2 (NOEXP); lô hết hạn + cách ly không tính
    const short = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3' }] });
    assert.equal(short.status, 409);
    assert.equal(short.body.error.code, 'INSUFFICIENT_STOCK');
    assert.deepEqual(short.body.error.details.lines[0], { lineNo: 1, itemId: item, warehouseId: w1, locationId: null, batchId: null, requested: '3', available: '2' });

    const bal = await api.get('/v1/stock/balances?warehouseId=' + w1 + '&itemId=' + item);
    assert.equal(bal.body.totals.expired, '4');
    assert.equal(bal.body.data.find((b: any) => b.batch.batchNumber === 'EXPIRED').batch.expired, true);
    const avail = await api.post('/v1/stock/availability', { warehouseId: w1, items: [{ itemId: item }], excludeExpired: true });
    assert.equal(avail.body.data[0].onHand, '11');
  });

  it('phân bổ tường minh (BR-07): lô hết hạn → BATCH_EXPIRED trừ DISPOSAL; cách ly → BATCH_NOT_AVAILABLE; tổng lệch → 400', async () => {
    const item = await newItem();
    const exp = await receive(item, '4', { batchNumber: 'E', expiresOn: day(-2) });
    const ok = await receive(item, '4', { batchNumber: 'OK', expiresOn: day(10) });
    const issueExpired = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: exp }] });
    assert.equal(issueExpired.status, 409);
    assert.equal(issueExpired.body.error.code, 'BATCH_EXPIRED');
    const sum = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3', allocations: [{ batchId: ok, quantity: '2' }] }] });
    assert.equal(sum.status, 400);
    assert.equal(sum.body.error.code, 'VALIDATION_FAILED');
    const dispose = await api.post('/v1/stock/exports', {
      type: 'DISPOSAL',
      reasonCode: 'EXPIRED',
      warehouseId: w1,
      lines: [{ itemId: item, quantity: '5', allocations: [{ batchId: exp, quantity: '4' }, { batchId: ok, quantity: '1' }] }],
    });
    assert.equal(dispose.status, 201, JSON.stringify(dispose.body));
    assert.deepEqual(await byBatch(item), { E: '0', OK: '3' });
    const tooMuch = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4', batchId: ok }] });
    assert.equal(tooMuch.body.error.code, 'INSUFFICIENT_STOCK');
    assert.equal(tooMuch.body.error.details.lines[0].batchId, ok);
    const v = (await api.get('/v1/batches/' + ok)).body.version;
    await api.patch('/v1/batches/' + ok, { version: v, status: 'RECALLED' });
    const recalled = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: ok }] });
    assert.equal(recalled.body.error.code, 'BATCH_NOT_AVAILABLE');
    const ret = await api.post('/v1/stock/exports', { type: 'SUPPLIER_RETURN', warehouseId: w1, lines: [{ itemId: item, quantity: '3', batchId: ok }] });
    assert.equal(ret.status, 201, JSON.stringify(ret.body));
    const reimport = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: ok }] });
    assert.equal(reimport.body.error.code, 'BATCH_NOT_AVAILABLE');
  });

  it('FIFO theo thời điểm nhận; MANUAL không gửi lô → 400 BATCH_REQUIRED', async () => {
    const fifo = await newItem({ allocationStrategy: 'FIFO' });
    await api.post('/v1/stock/imports', { warehouseId: w1, occurredAt: '2026-01-01T00:00:00Z', lines: [{ itemId: fifo, quantity: '2', batch: { batchNumber: 'OLD', expiresOn: day(60) } }] });
    await api.post('/v1/stock/imports', { warehouseId: w1, occurredAt: '2026-02-01T00:00:00Z', lines: [{ itemId: fifo, quantity: '2', batch: { batchNumber: 'NEW', expiresOn: day(5) } }] });
    const r = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: fifo, quantity: '3' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(await byBatch(fifo), { OLD: '0', NEW: '1' });
    const manual = await newItem({ allocationStrategy: 'MANUAL' });
    const lot = await receive(manual, '2', { batchNumber: 'M' });
    const none = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: manual, quantity: '1' }] });
    assert.equal(none.status, 400);
    assert.equal(none.body.error.code, 'BATCH_REQUIRED');
    assert.equal((await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: manual, quantity: '1', batchId: lot }] })).status, 201);
  });

  it('nhiều dòng cùng item: phân bổ tường minh được ưu tiên, tự phân bổ dùng phần còn lại', async () => {
    const item = await newItem();
    const soon = await receive(item, '2', { batchNumber: 'S', expiresOn: day(2) });
    await receive(item, '5', { batchNumber: 'L', expiresOn: day(20) });
    const r = await api.post('/v1/stock/exports', {
      warehouseId: w1,
      lines: [{ itemId: item, quantity: '3' }, { itemId: item, quantity: '2', batchId: soon }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(await byBatch(item), { S: '0', L: '2' });
  });

  it('chuyển kho giữ lô ở kho đích (BR-22); điều chỉnh: OUT cần batchId, IN tạo lô; đảo chứng từ trả lại đúng lô', async () => {
    const item = await newItem();
    const a = await receive(item, '3', { batchNumber: 'A', expiresOn: day(5) });
    const b = await receive(item, '3', { batchNumber: 'B', expiresOn: day(9) });
    const tr = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '4' }] });
    assert.equal(tr.status, 201, JSON.stringify(tr.body));
    assert.deepEqual(tr.body.movements.map((m: any) => [m.movementType, m.warehouseId === w1 ? 'w1' : 'w2', m.batchId === a ? 'A' : 'B', m.quantity]), [
      ['TRANSFER_OUT', 'w1', 'A', '-3'],
      ['TRANSFER_IN', 'w2', 'A', '3'],
      ['TRANSFER_OUT', 'w1', 'B', '-1'],
      ['TRANSFER_IN', 'w2', 'B', '1'],
    ]);
    assert.deepEqual(await byBatch(item, w2), { A: '3', B: '1' });

    const noBatch = await api.post('/v1/stock/adjustments', { warehouseId: w2, reasonCode: 'DAMAGED', lines: [{ itemId: item, direction: 'OUT', quantity: '1' }] });
    assert.equal(noBatch.status, 400);
    assert.equal(noBatch.body.error.code, 'BATCH_REQUIRED');
    const adj = await api.post('/v1/stock/adjustments', {
      warehouseId: w2,
      reasonCode: 'COUNT',
      lines: [
        { itemId: item, direction: 'OUT', quantity: '1', batchId: b },
        { itemId: item, direction: 'IN', quantity: '2', batch: { batchNumber: 'FOUND', expiresOn: day(4) } },
      ],
    });
    assert.equal(adj.status, 201, JSON.stringify(adj.body));
    assert.deepEqual(await byBatch(item, w2), { A: '3', B: '0', FOUND: '2' });

    const rev = await api.post('/v1/documents/' + tr.body.document.id + '/reverse', { reasonCode: 'WRONG' });
    assert.equal(rev.status, 409, 'B ở kho 2 đã bị điều chỉnh hết → không đủ để đảo');
    const revAdj = await api.post('/v1/documents/' + adj.body.document.id + '/reverse', { reasonCode: 'WRONG' });
    assert.equal(revAdj.status, 201, JSON.stringify(revAdj.body));
    const revTr = await api.post('/v1/documents/' + tr.body.document.id + '/reverse', { reasonCode: 'WRONG' });
    assert.equal(revTr.status, 201, JSON.stringify(revTr.body));
    assert.deepEqual(await byBatch(item, w1), { A: '3', B: '3' });
    assert.deepEqual(await byBatch(item, w2), { A: '0', B: '0', FOUND: '0' });
  });

  it('sự kiện out_of_stock theo tổng (kho, item): hết một lô nhưng còn lô khác thì không phát', async () => {
    const item = await newItem();
    const x = await receive(item, '1', { batchNumber: 'X', expiresOn: day(1) });
    await receive(item, '1', { batchNumber: 'Y', expiresOn: day(2) });
    const first = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: x }] });
    const second = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    const events = await h.query("SELECT correlation_id FROM outbox_events WHERE event_type = 'inventory.stock.out_of_stock' AND aggregate_id = $1", [item]);
    assert.equal(events.length, 1);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const exported = await h.query("SELECT payload FROM outbox_events WHERE event_type = 'inventory.stock.exported' AND aggregate_id = $1", [second.body.document.id]);
    assert.ok(exported[0].payload.data.lines[0].batchId);
  });

  it('API lô: list theo hạn, lịch sử, PATCH sai version → 409, CLOSED khi còn tồn → 422, chuyển trạng thái sai → 422', async () => {
    const item = await newItem();
    const id = await receive(item, '2', { batchNumber: 'H', expiresOn: day(3) });
    await receive(item, '2', { batchNumber: 'FAR', expiresOn: day(90) });
    const list = await api.get('/v1/batches?itemId=' + item + '&expiringBefore=' + day(10));
    assert.deepEqual(list.body.data.map((b: any) => b.batchNumber), ['H']);
    await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: id }] });
    const hist = await api.get('/v1/batches/' + id + '/history');
    assert.deepEqual(hist.body.data.map((m: any) => m.movementType), ['OUT', 'IN']);
    const stale = await api.patch('/v1/batches/' + id, { version: 99, status: 'QUARANTINE' });
    assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
    const close = await api.patch('/v1/batches/' + id, { version: 1, status: 'CLOSED' });
    assert.equal(close.status, 422);
    await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: id }] });
    const closed = await api.patch('/v1/batches/' + id, { version: 1, status: 'CLOSED' });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    const reopen = await api.patch('/v1/batches/' + id, { version: 2, status: 'ACTIVE' });
    assert.equal(reopen.status, 422);
    const audit = await h.query("SELECT action FROM audit_logs WHERE resource_id = $1", [id]);
    assert.deepEqual(audit.map((a) => a.action), ['batch.status_changed']);
    const unknown = await api.get('/v1/batches/00000000-0000-7000-8000-000000000000');
    assert.equal(unknown.status, 404);
  });

  it('PATCH lô cần quyền WRITE trên mọi kho đang giữ lô; tenant khác không thấy lô', async () => {
    const item = await newItem();
    const id = await receive(item, '2', { batchNumber: 'G' }, w2);
    const other = await h.client({ appCode: 'pos', tenantCode: 't1', allWarehouses: false });
    await h.admin.grantWarehouse({ appCode: 'pos', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ', 'WRITE'] });
    const denied = await other.patch('/v1/batches/' + id, { version: 1, status: 'QUARANTINE' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'WAREHOUSE_ACCESS_DENIED');
    assert.equal((await other.get('/v1/batches/' + id)).body.onHand, '0', 'không thấy tồn ở kho không được cấp');
    const t2 = await h.client({ appCode: 'canteen', tenantCode: 't2' });
    assert.equal((await t2.get('/v1/batches/' + id)).status, 404);
  });

  it('đồng thời: 2 lần xuất FEFO tranh phần tồn cuối → đúng một thành công; 2 lần nhập tạo cùng lô mới → một lô', async () => {
    const item = await newItem();
    await receive(item, '3', { batchNumber: 'P', expiresOn: day(5) });
    await receive(item, '2', { batchNumber: 'Q', expiresOn: day(6) });
    const results = await Promise.all([0, 1].map(() => api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4' }] })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.deepEqual(await byBatch(item), { P: '0', Q: '1' });

    const item2 = await newItem();
    const imports = await Promise.all(
      Array.from({ length: 5 }, () => api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item2, quantity: '1', batch: { batchNumber: 'SAME', expiresOn: day(7) } }] })),
    );
    assert.deepEqual(imports.map((r) => r.status), [201, 201, 201, 201, 201]);
    assert.equal(new Set(imports.map((r) => r.body.movements[0].batchId)).size, 1);
    assert.deepEqual(await byBatch(item2), { SAME: '5' });
  });

  it('idempotent replay nhập lô; đối soát R1/R2/R6 PASSED trên stock key có lô', async () => {
    const item = await newItem();
    const body = { warehouseId: w1, lines: [{ itemId: item, quantity: '2', batch: { batchNumber: 'R', expiresOn: day(4) } }] };
    const a = await api.post('/v1/stock/imports', body, 'batch-replay-1');
    const b = await api.post('/v1/stock/imports', body, 'batch-replay-1');
    assert.equal(a.status, 201);
    assert.deepEqual(b.body, a.body);
    assert.deepEqual(await byBatch(item), { R: '2' });
    const report = await new ReconciliationService(h.created.db).run(api.tenantId);
    assert.equal(report.status, 'PASSED', JSON.stringify(report.issues));
  });
});
