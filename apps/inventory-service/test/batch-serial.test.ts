import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-04 BATCH_SERIAL: serial gắn lô; serial.batch = line.batch; tổng serial theo lô = số lượng. */
describe('batch + serial tracking (P2-04)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let w2: string;
  let seq = 0;

  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'BS' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', trackingType: 'BATCH_SERIAL', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (itemId: string, batchNumber: string, serials: string[], warehouseId = w1, type = 'RECEIPT') => {
    const r = await api.post('/v1/stock/imports', { type, warehouseId, lines: [{ itemId, quantity: String(serials.length), batch: { batchNumber }, serials }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const serial = async (itemId: string, serialNumber: string) => {
    const r = await api.get('/v1/serials?itemId=' + itemId + '&serialNumber=' + encodeURIComponent(serialNumber));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.data[0];
  };
  const byBatch = async (itemId: string, warehouseId = w1) => {
    const r = await api.get('/v1/stock/balances?warehouseId=' + warehouseId + '&itemId=' + itemId + '&includeZero=true');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Object.fromEntries(r.body.data.map((b: any) => [b.batch.batchNumber, b.onHand])) as Record<string, string>;
  };
  const reconcileOk = async () => {
    const res = await new ReconciliationService(h.created.db).run();
    assert.equal(res.status, 'PASSED', JSON.stringify(res.issues));
  };

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).body.id;
  });
  after(async () => h?.close());

  it('tạo item BATCH_SERIAL (base unit lẻ → 400); nhập cần lô + serial; serial gắn lô của dòng', async () => {
    const frac = await api.post('/v1/items', { sku: 'BSKG', name: 'kg', baseUnit: 'kg', trackingType: 'BATCH_SERIAL' });
    assert.equal(frac.status, 400, JSON.stringify(frac.body));
    const item = await newItem();
    assert.equal((await api.get('/v1/items/' + item)).body.trackingType, 'BATCH_SERIAL');
    const noBatch = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['X'] }] });
    assert.equal(noBatch.body.error.code, 'BATCH_REQUIRED');
    const noSerial = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', batch: { batchNumber: 'L1' }, serials: ['X'] }] });
    assert.equal(noSerial.body.error.code, 'SERIAL_COUNT_MISMATCH');

    const body = await receive(item, 'L1', ['A1', 'A2']);
    const batchId = body.movements[0].batchId;
    assert.ok(batchId);
    assert.deepEqual(body.movements[0].serials, ['A1', 'A2']);
    const s = await serial(item, 'A1');
    assert.deepEqual([s.status, s.warehouseId, s.batchId], ['IN_STOCK', w1, batchId]);
    const doc = (await api.get('/v1/documents/' + body.document.id)).body;
    assert.deepEqual([doc.lines[0].serials, doc.lines[0].batchId ?? doc.lines[0].batch?.id], [['A1', 'A2'], batchId]);
    assert.deepEqual(await byBatch(item), { L1: '2' });
    await reconcileOk();
  });

  it('xuất 1 dòng serial thuộc 2 lô → tự tách 2 movement theo lô (không cần batchId); batchId lệch serial → 409 SERIAL_BATCH_MISMATCH', async () => {
    const item = await newItem();
    const b1 = (await receive(item, 'L1', ['M1', 'M2'])).movements[0].batchId;
    const b2 = (await receive(item, 'L2', ['M3'])).movements[0].batchId;

    const wrong = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: b2, serials: ['M1'] }] });
    assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
    assert.equal(wrong.body.error.code, 'SERIAL_BATCH_MISMATCH');
    const wrongAlloc = await api.post('/v1/stock/exports', {
      warehouseId: w1,
      lines: [{ itemId: item, quantity: '2', allocations: [{ batchId: b1, quantity: '2' }], serials: ['M1', 'M3'] }],
    });
    assert.equal(wrongAlloc.body.error.code, 'SERIAL_BATCH_MISMATCH');
    const missing = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['NOPE'] }] });
    assert.equal(missing.body.error.code, 'SERIAL_NOT_IN_WAREHOUSE');

    const out = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', serials: ['M3', 'M1'] }] });
    assert.equal(out.status, 201, JSON.stringify(out.body));
    const legs = out.body.movements.map((m: any) => [m.batchId, m.quantity, m.serials]).sort((a: any, b: any) => (a[0] < b[0] ? -1 : 1));
    assert.deepEqual(legs, [[b1, '-1', ['M1']], [b2, '-1', ['M3']]].sort((a: any, b: any) => (a[0] < b[0] ? -1 : 1)));
    assert.deepEqual(await byBatch(item), { L1: '1', L2: '0' });
    assert.equal((await serial(item, 'M1')).status, 'ISSUED');
    assert.equal((await serial(item, 'M1')).batchId, b1);

    const ok = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: b1, serials: ['M2'] }] });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    await reconcileOk();
  });

  it('chuyển kho giữ lô ở kho đích; trả hàng (CUSTOMER_RETURN) phải đúng lô của serial', async () => {
    const item = await newItem();
    const b1 = (await receive(item, 'L1', ['T1', 'T2'])).movements[0].batchId;
    const b2 = (await receive(item, 'L2', ['T3'])).movements[0].batchId;
    const tr = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '2', serials: ['T1', 'T3'] }] });
    assert.equal(tr.status, 201, JSON.stringify(tr.body));
    assert.equal(tr.body.movements.length, 4);
    for (const m of tr.body.movements) assert.deepEqual(m.serials, [m.batchId === b1 ? 'T1' : 'T3']);
    assert.deepEqual(await byBatch(item, w2), { L1: '1', L2: '1' });
    assert.deepEqual(await byBatch(item, w1), { L1: '1', L2: '0' });
    assert.deepEqual([(await serial(item, 'T3')).warehouseId, (await serial(item, 'T3')).batchId], [w2, b2]);

    await api.post('/v1/stock/exports', { warehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['T3'] }] });
    const badReturn = await api.post('/v1/stock/imports', { type: 'CUSTOMER_RETURN', warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: b1, serials: ['T3'] }] });
    assert.equal(badReturn.status, 409, JSON.stringify(badReturn.body));
    assert.equal(badReturn.body.error.code, 'SERIAL_BATCH_MISMATCH');
    assert.deepEqual([badReturn.body.error.details.serials[0].batchId, badReturn.body.error.details.serials[0].expectedBatchId], [b2, b1]);
    const ret = await api.post('/v1/stock/imports', { type: 'CUSTOMER_RETURN', warehouseId: w1, lines: [{ itemId: item, quantity: '1', batchId: b2, serials: ['T3'] }] });
    assert.equal(ret.status, 201, JSON.stringify(ret.body));
    assert.deepEqual(await byBatch(item, w1), { L1: '1', L2: '1' });
    await reconcileOk();
  });

  it('chính sách lô vẫn áp dụng: lô QUARANTINE chặn ISSUE (BATCH_NOT_AVAILABLE), DISPOSAL được; điều chỉnh giảm chỉ cần serial', async () => {
    const item = await newItem();
    const bq = (await receive(item, 'LQ', ['Q1', 'Q2', 'Q3'])).movements[0].batchId;
    const bt = (await api.get('/v1/batches/' + bq)).body;
    const p = await api.patch('/v1/batches/' + bq, { version: bt.version, status: 'QUARANTINE', reasonCode: 'QC' });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const issue = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['Q1'] }] });
    assert.equal(issue.status, 409);
    assert.equal(issue.body.error.code, 'BATCH_NOT_AVAILABLE');
    const disp = await api.post('/v1/stock/exports', { type: 'DISPOSAL', reasonCode: 'QC_FAIL', warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['Q1'] }] });
    assert.equal(disp.status, 201, JSON.stringify(disp.body));
    assert.equal((await serial(item, 'Q1')).status, 'DISPOSED');
    const adj = await api.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'LOST', lines: [{ itemId: item, direction: 'OUT', quantity: '1', serials: ['Q2'] }] });
    assert.equal(adj.status, 201, JSON.stringify(adj.body));
    assert.equal(adj.body.movements[0].batchId, bq);
    assert.equal((await serial(item, 'Q2')).status, 'LOST');
    const found = await api.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'FOUND', lines: [{ itemId: item, direction: 'IN', quantity: '1', batchId: bq, serials: ['Q2'] }] });
    assert.equal(found.status, 201, JSON.stringify(found.body));
    assert.deepEqual(await byBatch(item), { LQ: '2' });
    await reconcileOk();
  });

  it('đảo phiếu nhập → serial REGISTERED (giữ lô); nhập lại vào lô khác được (gắn lại lô); đảo xuất nhiều lô', async () => {
    const item = await newItem();
    const imp = await receive(item, 'WRONG', ['R1']);
    const wrongBatch = imp.movements[0].batchId;
    const rv = await api.post('/v1/documents/' + imp.document.id + '/reverse', { reasonCode: 'WRONG_BATCH' });
    assert.equal(rv.status, 201, JSON.stringify(rv.body));
    assert.deepEqual([(await serial(item, 'R1')).status, (await serial(item, 'R1')).batchId], ['REGISTERED', wrongBatch]);
    const right = (await receive(item, 'RIGHT', ['R1', 'R2'])).movements[0].batchId;
    assert.deepEqual([(await serial(item, 'R1')).status, (await serial(item, 'R1')).batchId], ['IN_STOCK', right]);
    const other = (await receive(item, 'OTHER', ['R3'])).movements[0].batchId;

    const out = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', serials: ['R1', 'R3'] }] });
    assert.equal(out.status, 201, JSON.stringify(out.body));
    const rvOut = await api.post('/v1/documents/' + out.body.document.id + '/reverse', { reasonCode: 'CANCEL' });
    assert.equal(rvOut.status, 201, JSON.stringify(rvOut.body));
    assert.deepEqual([(await serial(item, 'R1')).batchId, (await serial(item, 'R3')).batchId], [right, other]);
    assert.deepEqual(await byBatch(item), { WRONG: '0', RIGHT: '2', OTHER: '1' });
    await reconcileOk();
  });

  it('reconciliation: serial bị gắn sai lô bằng SQL → SERIAL_COUNT_MISMATCH theo lô', async () => {
    const item = await newItem();
    await receive(item, 'K1', ['K1-1']);
    const b2 = (await receive(item, 'K2', ['K2-1'])).movements[0].batchId;
    await h.query("UPDATE inventory_serials SET batch_id = $2 WHERE item_id = $1 AND serial_number = 'K1-1'", [item, b2]);
    const bad = await new ReconciliationService(h.created.db).run();
    assert.equal(bad.status, 'FAILED');
    const issues = bad.issues.filter((i) => i.issueType === 'SERIAL_COUNT_MISMATCH' && i.itemId === item);
    assert.equal(issues.length, 2, JSON.stringify(bad.issues));
    const k1 = (await h.query('SELECT id FROM inventory_batches WHERE item_id = $1 AND batch_number = $2', [item, 'K1']))[0].id;
    await h.query("UPDATE inventory_serials SET batch_id = $2 WHERE item_id = $1 AND serial_number = 'K1-1'", [item, k1]);
    await reconcileOk();
  });
});
