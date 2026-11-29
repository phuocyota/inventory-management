import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-08 Stocktaking: snapshot, chênh lệch theo snapshot khi có movement sau snapshot, BLOCK_MOVEMENTS, lô, serial, quyền. */
describe('stocktake (P2-08)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let w2: string;
  let seq = 0;

  const ok = (r: { status: number; body: unknown }, status = 201) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as any;
  };
  const fail = (r: { status: number; body: any }, status: number, code: string) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    assert.equal(r.body.error.code, code, JSON.stringify(r.body));
    return r.body.error;
  };
  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'K' + String(++seq).padStart(3, '0');
    return ok(await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra })).id as string;
  };
  const newLoc = async (warehouseId: string, code: string) => ok(await api.post('/v1/warehouses/' + warehouseId + '/locations', { code, locationType: 'BIN' })) as { id: string };
  const onHand = async (itemId: string, warehouseId = w1) => {
    const r = ok(await api.get('/v1/stock/balances?warehouseId=' + warehouseId + '&itemId=' + itemId), 200);
    return r.totals.onHand as string;
  };
  const create = async (body: Record<string, unknown>) => ok(await api.post('/v1/stocktakes', { warehouseId: w1, scopeType: 'WAREHOUSE', ...body }));
  const act = (id: string, action: string, body?: unknown) => api.post('/v1/stocktakes/' + id + '/' + action, body);
  const startNew = async (body: Record<string, unknown>) => {
    const st = await create(body);
    return ok(await act(st.id, 'start'), 200);
  };
  const line = (st: any, itemId: string, batchId: string | null = null) => st.lines.find((l: any) => l.itemId === itemId && l.batchId === batchId);
  const finish = async (id: string) => {
    ok(await act(id, 'submit'), 200);
    return ok(await act(id, 'complete', {}), 200);
  };

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = ok(await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).id;
    w2 = ok(await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).id;
  });
  after(async () => h?.close());

  it('QUANTITY: snapshot → movement sau snapshot giữ nguyên → chênh lệch theo snapshot; chứng từ STOCKTAKE_ADJUSTMENT + event', async () => {
    const a = await newItem();
    const b = await newItem();
    const c = await newItem();
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: a, quantity: '10' }, { itemId: b, quantity: '4' }, { itemId: c, quantity: '2' }] }));
    const draft = await create({ scopeType: 'ITEM', scope: { itemIds: [a, b, c] } });
    assert.match(draft.stocktakeNo, /^ST-\d{4}-\d{6}$/);
    assert.deepEqual([draft.status, draft.summary.lineCount], ['DRAFT', 0]);
    const st = ok(await act(draft.id, 'start'), 200);
    assert.equal(st.status, 'COUNTING');
    assert.ok(st.snapshotAt && st.snapshotSeq);
    assert.deepEqual(st.lines.map((l: any) => [l.itemId, l.systemQuantity, l.countedQuantity]), [[a, '10', null], [b, '4', null], [c, '2', null]]);
    // sau snapshot: xuất 3 (freeze NONE không chặn) — thực tế đếm 8 tức là mất 2 so với snapshot
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: a, quantity: '3' }] }));
    fail(await act(st.id, 'submit'), 409, 'STOCKTAKE_INCOMPLETE');
    const counted = ok(await act(st.id, 'counts', { counts: [{ lineId: line(st, a).id, countedQuantity: '8' }, { itemId: b, countedQuantity: '5' }] }), 200);
    assert.deepEqual([line(counted, a).difference, line(counted, b).difference, counted.summary.uncountedLines], ['-2', '1', 1]);
    const inc = fail(await act(st.id, 'submit'), 409, 'STOCKTAKE_INCOMPLETE');
    assert.deepEqual(inc.details.lineNos, [3]);
    // đếm lại (ghi đè) — cùng số là idempotent
    ok(await act(st.id, 'counts', { counts: [{ itemId: c, countedQuantity: '2' }, { itemId: b, countedQuantity: '5', note: 'recount' }] }), 200);
    fail(await act(st.id, 'complete', {}), 409, 'STOCKTAKE_INVALID_STATE');
    const done = await finish(st.id);
    assert.deepEqual([done.stocktake.status, done.document.type, done.document.reasonCode], ['COMPLETED', 'STOCKTAKE_ADJUSTMENT', 'STOCKTAKE']);
    assert.equal(done.stocktake.adjustmentDocumentId, done.document.id);
    assert.deepEqual(done.movements.map((m: any) => [m.itemId, m.movementType, m.quantity]), [[a, 'ADJUST_OUT', '-2'], [b, 'ADJUST_IN', '1']]);
    assert.deepEqual([await onHand(a), await onHand(b), await onHand(c)], ['5', '5', '2']);
    const doc = ok(await api.get('/v1/documents/' + done.document.id), 200);
    assert.equal(doc.type, 'STOCKTAKE_ADJUSTMENT');
    const events = await h.query("SELECT event_type, payload FROM outbox_events WHERE aggregate_id = $1", [st.id]);
    assert.deepEqual(events.map((e) => e.event_type), ['inventory.stocktaking.completed']);
    assert.equal(events[0].payload.data.adjustmentDocumentId, done.document.id);
    assert.equal(events[0].payload.data.lines.length, 2);
    fail(await act(st.id, 'cancel', {}), 409, 'STOCKTAKE_INVALID_STATE');
    fail(await act(st.id, 'counts', { counts: [{ itemId: a, countedQuantity: '1' }] }), 409, 'STOCKTAKE_INVALID_STATE');
    // không chênh lệch → hoàn tất không sinh chứng từ
    const same = await startNew({ scopeType: 'ITEM', scope: { itemIds: [c] } });
    ok(await act(same.id, 'counts', { counts: [{ itemId: c, countedQuantity: '2' }] }), 200);
    const none = await finish(same.id);
    assert.deepEqual([none.document, none.movements, none.stocktake.adjustmentDocumentId], [null, [], null]);
  });

  it('BLOCK_MOVEMENTS: chặn posting vào phạm vi (nhập/xuất/đảo/confirm reservation) sau start; ngoài phạm vi qua; cancel gỡ freeze; chồng phạm vi bị cấm', async () => {
    const item = await newItem();
    const other = await newItem();
    const la = await newLoc(w1, 'FA');
    const lb = await newLoc(w1, 'FB');
    const imp = ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '5', locationId: la.id }, { itemId: item, quantity: '5', locationId: lb.id }] }));
    const res = ok(await api.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: la.id }] }));
    const draft = await create({ scopeType: 'LOCATION', scope: { locationIds: [la.id] }, freezeMode: 'BLOCK_MOVEMENTS' });
    // DRAFT chưa chặn
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: la.id }] }));
    const st = ok(await act(draft.id, 'start'), 200);
    assert.deepEqual(st.lines.map((l: any) => [l.locationId, l.systemQuantity]), [[la.id, '6']]);
    const e = fail(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: other, quantity: '1', locationId: lb.id }, { itemId: item, quantity: '1', locationId: la.id }] }), 409, 'STOCKTAKE_IN_PROGRESS');
    assert.deepEqual([e.details.stocktakeId, e.details.lines], [st.id, [2]]);
    fail(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: la.id }] }), 409, 'STOCKTAKE_IN_PROGRESS');
    fail(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '1', sourceLocationId: lb.id, targetLocationId: la.id }] }), 409, 'STOCKTAKE_IN_PROGRESS');
    fail(await api.post('/v1/documents/' + imp.document.id + '/reverse', { reasonCode: 'X' }), 409, 'STOCKTAKE_IN_PROGRESS');
    fail(await api.post('/v1/reservations/' + res.id + '/confirm', {}), 409, 'STOCKTAKE_IN_PROGRESS');
    // ngoài phạm vi: location khác, kho khác
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', locationId: lb.id }] }));
    ok(await api.post('/v1/stock/imports', { warehouseId: w2, lines: [{ itemId: item, quantity: '1' }] }));
    // kiểm kê thứ hai chồng phạm vi (WAREHOUSE ⊇ location FA) → cấm; phạm vi rời (FB) được
    const clash = await create({});
    fail(await act(clash.id, 'start'), 409, 'STOCKTAKE_IN_PROGRESS');
    const disjoint = ok(await act((await create({ scopeType: 'LOCATION', scope: { locationIds: [lb.id] } })).id, 'start'), 200);
    ok(await act(disjoint.id, 'cancel', { reason: 'TEST' }), 200);
    const cancelled = ok(await act(st.id, 'cancel', { reason: 'ABORT' }), 200);
    assert.deepEqual([cancelled.status, cancelled.cancelledReason], ['CANCELLED', 'ABORT']);
    ok(await api.post('/v1/reservations/' + res.id + '/confirm', {}), 200);
    ok(await act(clash.id, 'start'), 200);
    ok(await act(clash.id, 'cancel', {}), 200);
  });

  it('BLOCK_MOVEMENTS: complete của chính kiểm kê được ghi sổ; điều chỉnh vượt tồn hiện tại → INSUFFICIENT_STOCK kèm ánh xạ dòng', async () => {
    const item = await newItem();
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3' }] }));
    const frozen = await startNew({ scopeType: 'ITEM', scope: { itemIds: [item] }, freezeMode: 'BLOCK_MOVEMENTS' });
    ok(await act(frozen.id, 'counts', { counts: [{ itemId: item, countedQuantity: '1' }] }), 200);
    const done = await finish(frozen.id);
    assert.deepEqual(done.movements.map((m: any) => m.quantity), ['-2']);
    assert.equal(await onHand(item), '1');
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] }));

    // NONE: snapshot 4, xuất 3 sau snapshot, đếm 0 → cần −4 nhưng chỉ còn 1
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4' }] }));
    const st = await startNew({ scopeType: 'ITEM', scope: { itemIds: [item] } });
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3' }] }));
    ok(await act(st.id, 'counts', { counts: [{ itemId: item, countedQuantity: '0' }] }), 200);
    ok(await act(st.id, 'submit'), 200);
    const e = fail(await act(st.id, 'complete', {}), 409, 'INSUFFICIENT_STOCK');
    assert.deepEqual(e.details.stocktakeLineNos, { 1: 1 });
    assert.equal(ok(await api.get('/v1/stocktakes/' + st.id), 200).status, 'SUBMITTED');
    ok(await act(st.id, 'cancel', {}), 200);
  });

  it('hàng lạ + phạm vi + validation: key mới trong phạm vi → dòng system 0; ngoài phạm vi 400; lineId lạ 404; lô bắt buộc với item BATCH', async () => {
    const item = await newItem();
    const stranger = await newItem();
    const lot = await newItem({ trackingType: 'BATCH' });
    const zone = await newLoc(w1, 'HZ');
    const outside = await newLoc(w1, 'HO');
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', locationId: zone.id }] }));
    const st = await startNew({ scopeType: 'LOCATION', scope: { locationIds: [zone.id] } });
    assert.equal(st.lines.length, 1);
    const upd = ok(await act(st.id, 'counts', { counts: [{ itemId: stranger, locationId: zone.id, countedQuantity: '3' }] }), 200);
    const extra = line(upd, stranger);
    assert.deepEqual([extra.fromSnapshot, extra.systemQuantity, extra.countedQuantity, extra.lineNo], [false, '0', '3', 2]);
    fail(await act(st.id, 'counts', { counts: [{ itemId: stranger, locationId: outside.id, countedQuantity: '1' }] }), 400, 'STOCKTAKE_OUT_OF_SCOPE');
    fail(await act(st.id, 'counts', { counts: [{ itemId: stranger, countedQuantity: '1' }] }), 400, 'STOCKTAKE_OUT_OF_SCOPE');
    fail(await act(st.id, 'counts', { counts: [{ lineId: '0190a5a0-0000-7000-8000-000000000000', countedQuantity: '1' }] }), 404, 'NOT_FOUND');
    fail(await act(st.id, 'counts', { counts: [{ itemId: lot, locationId: zone.id, countedQuantity: '1' }] }), 400, 'BATCH_REQUIRED');
    fail(await act(st.id, 'counts', { counts: [{ itemId: item, locationId: zone.id, countedQuantity: '1.5' }] }), 400, 'FRACTIONAL_QUANTITY_NOT_ALLOWED');
    fail(await act(st.id, 'counts', { counts: [{ itemId: item, locationId: zone.id, countedQuantity: '1' }, { lineId: st.lines[0].id, countedQuantity: '2' }] }), 400, 'VALIDATION_FAILED');
    fail(await api.post('/v1/stocktakes', { warehouseId: w1, scopeType: 'LOCATION', scope: {} }), 400, 'VALIDATION_FAILED');
    fail(await api.post('/v1/stocktakes', { warehouseId: w1, scopeType: 'LOCATION', scope: { locationIds: [(await newLoc(w2, 'HX')).id] } }), 404, 'NOT_FOUND');
    ok(await act(st.id, 'counts', { counts: [{ lineId: st.lines[0].id, countedQuantity: '2' }] }), 200);
    const done = await finish(st.id);
    assert.deepEqual(done.movements.map((m: any) => [m.itemId, m.locationId, m.quantity]), [[stranger, zone.id, '3']]);
    // đọc + list
    const got = ok(await api.get('/v1/stocktakes/' + st.id), 200);
    assert.deepEqual(got.summary, { lineCount: 2, countedLines: 2, uncountedLines: 0, differenceLines: 1 });
    const list = ok(await api.get('/v1/stocktakes?warehouseId=' + w1 + '&status=COMPLETED&limit=200'), 200);
    assert.ok(list.data.some((s: any) => s.id === st.id && s.lines === undefined));
  });

  it('BATCH: mỗi lô một dòng, chênh lệch đúng lô (lô hết hạn vẫn điều chỉnh được)', async () => {
    const item = await newItem({ trackingType: 'BATCH' });
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '5', batch: { batchNumber: 'B1', expiresOn: '2020-01-01' } }, { itemId: item, quantity: '5', batch: { batchNumber: 'B2' } }] }));
    const batches = ok(await api.get('/v1/batches?itemId=' + item), 200).data;
    const b1 = batches.find((b: any) => b.batchNumber === 'B1').id;
    const b2 = batches.find((b: any) => b.batchNumber === 'B2').id;
    const st = await startNew({ scopeType: 'ITEM', scope: { itemIds: [item] } });
    assert.deepEqual(st.lines.map((l: any) => l.batchId), [b1, b2]);
    ok(await act(st.id, 'counts', { counts: [{ itemId: item, batchId: b1, countedQuantity: '2' }, { lineId: line(st, item, b2).id, countedQuantity: '7' }] }), 200);
    const done = await finish(st.id);
    assert.deepEqual(done.movements.map((m: any) => [m.batchId, m.movementType, m.quantity]), [[b1, 'ADJUST_OUT', '-3'], [b2, 'ADJUST_IN', '2']]);
    assert.equal(await onHand(item), '9');
  });

  it('SERIAL: MISSING → LOST, UNEXPECTED mới → nhập, serial đã rời sau snapshot bỏ qua; serial ở kho khác → STOCKTAKE_SERIAL_CONFLICT; reconcile PASSED', async () => {
    const item = await newItem({ trackingType: 'SERIAL' });
    const loc = await newLoc(w1, 'SR');
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4', serials: ['S1', 'S2', 'S3', 'S4'], locationId: loc.id }] }));
    ok(await api.post('/v1/stock/imports', { warehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['S9'] }] }));
    const st = await startNew({ scopeType: 'ITEM', scope: { itemIds: [item] } });
    assert.deepEqual(st.lines[0].serials, { found: [], missing: ['S1', 'S2', 'S3', 'S4'], unexpected: [] });
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['S4'], locationId: loc.id }] }));
    fail(await act(st.id, 'counts', { counts: [{ itemId: item, locationId: loc.id, countedQuantity: '2', serials: ['S1'] }] }), 400, 'SERIAL_COUNT_MISMATCH');
    const c1 = ok(await act(st.id, 'counts', { counts: [{ itemId: item, locationId: loc.id, countedQuantity: '4', serials: ['S1', 'S2', 'S5', 'S9'] }] }), 200);
    assert.deepEqual(c1.lines[0].serials, { found: ['S1', 'S2'], missing: ['S3', 'S4'], unexpected: ['S5', 'S9'] });
    ok(await act(st.id, 'submit'), 200);
    const e = fail(await act(st.id, 'complete', {}), 409, 'STOCKTAKE_SERIAL_CONFLICT');
    assert.deepEqual(e.details.serials.map((s: any) => [s.serialNumber, s.reason, s.warehouseId]), [['S9', 'LOCATED_ELSEWHERE', w2]]);
    // xử lý thủ công: chuyển S9 về đúng location → hoàn tất bỏ qua S9 (đã ở đúng chỗ)
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w2, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['S9'], targetLocationId: loc.id }] }));
    const done = ok(await act(st.id, 'complete', {}), 200);
    assert.deepEqual(done.movements.map((m: any) => [m.movementType, m.serials]), [['ADJUST_OUT', ['S3']], ['ADJUST_IN', ['S5']]]);
    const status = async (sn: string) => ok(await api.get('/v1/serials?itemId=' + item + '&serialNumber=' + sn), 200).data[0].status;
    assert.deepEqual([await status('S3'), await status('S4'), await status('S5'), await status('S9')], ['LOST', 'ISSUED', 'IN_STOCK', 'IN_STOCK']);
    assert.equal(await onHand(item), '4');
    const run = await new ReconciliationService(h.created.db).run();
    assert.equal(run.status, 'PASSED', JSON.stringify(run.issues));
  });

  it('song song: start BLOCK_MOVEMENTS giữa 20 phiếu xuất — mỗi phiếu hoặc nằm trong snapshot hoặc bị chặn (snapshot nhất quán)', async () => {
    const item = await newItem();
    ok(await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '100' }] }));
    const draft = await create({ scopeType: 'ITEM', scope: { itemIds: [item] }, freezeMode: 'BLOCK_MOVEMENTS' });
    const exports = Array.from({ length: 20 }, (_, i) =>
      new Promise((r) => setTimeout(r, i * 10)).then(() => api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] })),
    );
    const started = new Promise((r) => setTimeout(r, 70)).then(() => act(draft.id, 'start'));
    const [results, st] = await Promise.all([Promise.all(exports), started]);
    const posted = results.filter((r) => r.status === 201).length;
    const blocked = results.filter((r) => r.status === 409 && r.body.error.code === 'STOCKTAKE_IN_PROGRESS').length;
    assert.equal(posted + blocked, 20, JSON.stringify(results.filter((r) => r.status !== 201 && r.status !== 409).map((r) => r.body)));
    const snap = ok(st, 200);
    assert.equal(snap.lines[0].systemQuantity, String(100 - posted));
    assert.equal(await onHand(item), String(100 - posted));
    ok(await act(draft.id, 'cancel', {}), 200);
  });

  it('quyền: không có quyền STOCKTAKE trên kho → 403; thiếu scope stocktake:write → 403; đọc cần READ; tenant khác → 404', async () => {
    const st = await create({});
    const vending = await h.client({ appCode: 'vending', tenantCode: 't1' });
    await h.admin.grantWarehouse({ appCode: 'vending', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ', 'WRITE'] });
    const denied = fail(await vending.post('/v1/stocktakes', { warehouseId: w1, scopeType: 'WAREHOUSE' }), 403, 'WAREHOUSE_ACCESS_DENIED');
    assert.equal(denied.details.permission, 'STOCKTAKE');
    fail(await vending.post('/v1/stocktakes/' + st.id + '/start'), 403, 'WAREHOUSE_ACCESS_DENIED');
    assert.equal(ok(await vending.get('/v1/stocktakes/' + st.id), 200).id, st.id);
    const noScope = await h.client({ appCode: 'kiosk', tenantCode: 't1', allWarehouses: true, scopes: ['stock:read', 'stock:write'] });
    fail(await noScope.post('/v1/stocktakes', { warehouseId: w1, scopeType: 'WAREHOUSE' }), 403, 'SCOPE_MISSING');
    const t2 = await h.client({ appCode: 'canteen', tenantCode: 't2', createApp: false });
    fail(await t2.get('/v1/stocktakes/' + st.id), 404, 'NOT_FOUND');
    ok(await act(st.id, 'cancel', {}), 200);
  });
});
