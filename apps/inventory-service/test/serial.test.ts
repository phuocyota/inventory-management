import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-03 Serial: TEST_STRATEGY case 6, 7, 8 + I-08 + lịch sử/vị trí. */
describe('serial tracking (P2-03)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let w2: string;
  let seq = 0;

  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'S' + ++seq;
    const r = await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', trackingType: 'SERIAL', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const receive = async (itemId: string, serials: string[], warehouseId = w1) => {
    const r = await api.post('/v1/stock/imports', { warehouseId, lines: [{ itemId, quantity: String(serials.length), serials }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const serial = async (itemId: string, serialNumber: string) => {
    const r = await api.get('/v1/serials?itemId=' + itemId + '&serialNumber=' + encodeURIComponent(serialNumber));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.data[0];
  };
  const onHand = async (itemId: string, warehouseId: string) => {
    const r = await api.post('/v1/stock/availability', { warehouseId, items: [{ itemId }] });
    return r.body.data[0].onHand as string;
  };

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).body.id;
  });
  after(async () => h?.close());

  it('tạo item SERIAL: base unit cho phép số lẻ → 400; nhập trả serials theo movement, serial IN_STOCK, document có serials', async () => {
    const frac = await api.post('/v1/items', { sku: 'SKG', name: 'kg', baseUnit: 'kg', trackingType: 'SERIAL' });
    assert.equal(frac.status, 400, JSON.stringify(frac.body));
    const item = await newItem();
    assert.equal((await api.get('/v1/items/' + item)).body.serialUniquenessScope, 'ITEM');
    const body = await receive(item, ['SN001', 'SN002']);
    assert.deepEqual(body.movements[0].serials, ['SN001', 'SN002']);
    assert.equal(body.movements[0].onHandAfter, '2');
    const s = await serial(item, 'SN001');
    assert.deepEqual([s.status, s.warehouseId, s.lastMovement.documentId], ['IN_STOCK', w1, body.document.id]);
    const doc = (await api.get('/v1/documents/' + body.document.id)).body;
    assert.deepEqual(doc.lines[0].serials, ['SN001', 'SN002']);
    assert.equal(await onHand(item, w1), '2');
  });

  it('validation: số serial ≠ số lượng → 400 SERIAL_COUNT_MISMATCH; item serial gửi batch / item thường gửi serials → TRACKING_TYPE_MISMATCH; số lẻ → 400', async () => {
    const item = await newItem();
    const mismatch = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3', serials: ['A', 'B'] }] });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error.code, 'SERIAL_COUNT_MISMATCH');
    assert.deepEqual([mismatch.body.error.details.expected, mismatch.body.error.details.actual], ['3', 2]);
    const missing = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(missing.body.error.code, 'SERIAL_COUNT_MISMATCH');
    const withBatch = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['A'], batch: { batchNumber: 'L' } }] });
    assert.equal(withBatch.body.error.code, 'TRACKING_TYPE_MISMATCH');
    const plain = (await api.post('/v1/items', { sku: 'PLAIN-S', name: 'p', baseUnit: 'pcs' })).body.id;
    const onPlain = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: plain, quantity: '1', serials: ['A'] }] });
    assert.equal(onPlain.body.error.code, 'TRACKING_TYPE_MISMATCH');
    const fractional = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1.5', serials: ['A'] }] });
    assert.equal(fractional.status, 400);
    const blank = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: [' A'] }] });
    assert.equal(blank.body.error.code, 'VALIDATION_FAILED');
  });

  it('quy đổi đơn vị: 1 hộp = 3 cái → cần 3 serial', async () => {
    const item = await newItem({ unitConversions: [{ unit: 'box', factorToBase: '3' }] });
    const r = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', unit: 'box', serials: ['X1', 'X2', 'X3'] }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.movements[0].quantity, '3');
  });

  it('case 6: trùng trong request → 400; trùng với serial đã có → 409 SERIAL_ALREADY_EXISTS; phạm vi ITEM cho phép trùng ở item khác, TENANT thì không', async () => {
    const item = await newItem();
    const dupLine = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '2', serials: ['D1', 'D1'] }] });
    assert.equal(dupLine.status, 400);
    assert.equal(dupLine.body.error.code, 'DUPLICATE_SERIAL_IN_REQUEST');
    const dupLines = await api.post('/v1/stock/imports', {
      warehouseId: w1,
      lines: [
        { itemId: item, quantity: '1', serials: ['D2'] },
        { itemId: item, quantity: '1', serials: ['D2'] },
      ],
    });
    assert.equal(dupLines.body.error.code, 'DUPLICATE_SERIAL_IN_REQUEST');
    assert.deepEqual(dupLines.body.error.details.serials[0], { serialNumber: 'D2', lineNos: [1, 2] });

    await receive(item, ['E1']);
    const again = await api.post('/v1/stock/imports', { warehouseId: w2, lines: [{ itemId: item, quantity: '2', serials: ['E2', 'E1'] }] });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'SERIAL_ALREADY_EXISTS');
    assert.deepEqual(again.body.error.details.serials.map((s: any) => s.serialNumber), ['E1']);
    assert.equal((await h.query('SELECT count(*)::int AS n FROM inventory_serials WHERE serial_number = $1', ['E2']))[0].n, 0);

    const other = await newItem();
    await receive(other, ['E1']); // phạm vi ITEM: item khác được dùng cùng số

    const t1 = await newItem({ serialUniquenessScope: 'TENANT' });
    const t2 = await newItem({ serialUniquenessScope: 'TENANT' });
    await receive(t1, ['IOT-1']);
    const cross = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: t2, quantity: '1', serials: ['IOT-1'] }] });
    assert.equal(cross.status, 409);
    assert.equal(cross.body.error.code, 'SERIAL_ALREADY_EXISTS');
    const toItemScope = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['IOT-1'] }] });
    assert.equal(toItemScope.body.error.code, 'SERIAL_ALREADY_EXISTS');
  });

  it('case 6 song song: 6 request nhập cùng serial → đúng 1 thành công; 2 item phạm vi TENANT song song → 1 thành công (unique index)', async () => {
    const item = await newItem();
    const results = await Promise.all(Array.from({ length: 6 }, () => api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['RACE-1'] }] })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409]);
    assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'SERIAL_ALREADY_EXISTS'));
    assert.equal(await onHand(item, w1), '1');

    for (let round = 0; round < 3; round++) {
      const a = await newItem({ serialUniquenessScope: 'TENANT' });
      const b = await newItem({ serialUniquenessScope: 'TENANT' });
      const sn = 'TRACE-' + round;
      const rs = await Promise.all([a, b].map((itemId) => api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId, quantity: '1', serials: [sn] }] })));
      assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409], JSON.stringify(rs.map((r) => r.body)));
      assert.equal(rs.find((r) => r.status === 409)!.body.error.code, 'SERIAL_ALREADY_EXISTS');
      assert.equal((await h.query('SELECT count(*)::int AS n FROM inventory_serials WHERE serial_number = $1', [sn]))[0].n, 1);
    }
  });

  it('case 7: serial ở W2, xuất từ W1 → 409 SERIAL_NOT_IN_WAREHOUSE; chuyển kho đổi vị trí + lịch sử', async () => {
    const item = await newItem();
    await receive(item, ['T1', 'T2']);
    const tr = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['T1'] }] });
    assert.equal(tr.status, 201, JSON.stringify(tr.body));
    assert.deepEqual(tr.body.movements.map((m: any) => [m.movementType, m.warehouseId, m.serials]), [
      ['TRANSFER_OUT', w1, ['T1']],
      ['TRANSFER_IN', w2, ['T1']],
    ]);
    const wrong = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['T1'] }] });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.code, 'SERIAL_NOT_IN_WAREHOUSE');
    assert.deepEqual(wrong.body.error.details.serials[0], { lineNo: 1, serialNumber: 'T1', status: 'IN_STOCK', warehouseId: w2 });
    const unknown = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['NOPE'] }] });
    assert.equal(unknown.body.error.code, 'SERIAL_NOT_IN_WAREHOUSE');
    // chuyển ngược serial không nằm ở kho nguồn
    const badTransfer = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['T1'] }] });
    assert.equal(badTransfer.body.error.code, 'SERIAL_NOT_IN_WAREHOUSE');

    const s = await serial(item, 'T1');
    const loc = (await api.get('/v1/serials/' + s.id + '/location')).body;
    assert.deepEqual([loc.status, loc.inStock, loc.warehouseId, loc.warehouseCode], ['IN_STOCK', true, w2, 'W2']);
    const hist = (await api.get('/v1/serials/' + s.id + '/history')).body;
    assert.deepEqual(hist.data.map((x: any) => [x.movementType, x.warehouseCode, x.fromStatus, x.toStatus]), [
      ['TRANSFER_IN', 'W2', 'IN_TRANSIT', 'IN_STOCK'],
      ['TRANSFER_OUT', 'W1', 'IN_STOCK', 'IN_TRANSIT'],
      ['IN', 'W1', null, 'IN_STOCK'],
    ]);
    assert.deepEqual([await onHand(item, w1), await onHand(item, w2)], ['1', '1']);
  });

  it('case 8: serial đã bán (ISSUED) → 409 SERIAL_NOT_AVAILABLE; trả hàng (CUSTOMER_RETURN) → IN_STOCK; nhập mua lại → SERIAL_ALREADY_EXISTS', async () => {
    const item = await newItem();
    await receive(item, ['P1']);
    const sold = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['P1'] }] });
    assert.equal(sold.status, 201, JSON.stringify(sold.body));
    const s = await serial(item, 'P1');
    assert.deepEqual([s.status, s.warehouseId], ['ISSUED', null]);
    const loc = (await api.get('/v1/serials/' + s.id + '/location')).body;
    assert.deepEqual([loc.inStock, loc.lastKnownWarehouseId], [false, w1]);
    const again = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['P1'] }] });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'SERIAL_NOT_AVAILABLE');
    const rebuy = await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['P1'] }] });
    assert.equal(rebuy.body.error.code, 'SERIAL_ALREADY_EXISTS');
    const ret = await api.post('/v1/stock/imports', { type: 'CUSTOMER_RETURN', warehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['P1'] }] });
    assert.equal(ret.status, 201, JSON.stringify(ret.body));
    assert.deepEqual([(await serial(item, 'P1')).status, (await serial(item, 'P1')).warehouseId], ['IN_STOCK', w2]);
  });

  it('điều chỉnh: OUT serialStatus DAMAGED; tìm lại bằng ADJUST_IN → IN_STOCK; DISPOSAL → DISPOSED', async () => {
    const item = await newItem();
    await receive(item, ['A1', 'A2']);
    const dmg = await api.post('/v1/stock/adjustments', {
      warehouseId: w1,
      reasonCode: 'DAMAGED',
      lines: [{ itemId: item, direction: 'OUT', quantity: '1', serials: ['A1'], serialStatus: 'DAMAGED' }],
    });
    assert.equal(dmg.status, 201, JSON.stringify(dmg.body));
    assert.equal((await serial(item, 'A1')).status, 'DAMAGED');
    const lost = await api.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'LOST', lines: [{ itemId: item, direction: 'OUT', quantity: '1', serials: ['A2'] }] });
    assert.equal(lost.status, 201);
    assert.equal((await serial(item, 'A2')).status, 'LOST');
    const found = await api.post('/v1/stock/adjustments', { warehouseId: w2, reasonCode: 'FOUND', lines: [{ itemId: item, direction: 'IN', quantity: '1', serials: ['A2'] }] });
    assert.equal(found.status, 201, JSON.stringify(found.body));
    assert.deepEqual([(await serial(item, 'A2')).status, (await serial(item, 'A2')).warehouseId], ['IN_STOCK', w2]);
    const badStatus = await api.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'X', lines: [{ itemId: item, direction: 'IN', quantity: '1', serials: ['A3'], serialStatus: 'LOST' }] });
    assert.equal(badStatus.status, 400);
    const disp = await api.post('/v1/stock/exports', { type: 'DISPOSAL', reasonCode: 'BROKEN', warehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['A2'] }] });
    assert.equal(disp.status, 201, JSON.stringify(disp.body));
    assert.equal((await serial(item, 'A2')).status, 'DISPOSED');
  });

  it('đảo chứng từ: xuất bị đảo → serial về IN_STOCK; nhập đã bị xuất tiếp → 409 SERIAL_NOT_AVAILABLE; đảo nhập → REGISTERED rồi nhập lại được; đảo chuyển kho', async () => {
    const item = await newItem();
    const imp = await receive(item, ['R1', 'R2']);
    const out = await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1', serials: ['R1'] }] });
    const blocked = await api.post('/v1/documents/' + imp.document.id + '/reverse', { reasonCode: 'WRONG' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'SERIAL_NOT_AVAILABLE');
    const rv = await api.post('/v1/documents/' + out.body.document.id + '/reverse', { reasonCode: 'CANCEL' });
    assert.equal(rv.status, 201, JSON.stringify(rv.body));
    assert.deepEqual(rv.body.movements[0].serials, ['R1']);
    assert.deepEqual([(await serial(item, 'R1')).status, (await serial(item, 'R1')).warehouseId], ['IN_STOCK', w1]);
    const rvImp = await api.post('/v1/documents/' + imp.document.id + '/reverse', { reasonCode: 'WRONG' });
    assert.equal(rvImp.status, 201, JSON.stringify(rvImp.body));
    assert.equal((await serial(item, 'R1')).status, 'REGISTERED');
    assert.equal(await onHand(item, w1), '0');
    await receive(item, ['R1']);

    const tr = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['R1'] }] });
    const rvTr = await api.post('/v1/documents/' + tr.body.document.id + '/reverse', { reasonCode: 'BACK' });
    assert.equal(rvTr.status, 201, JSON.stringify(rvTr.body));
    assert.deepEqual([(await serial(item, 'R1')).status, (await serial(item, 'R1')).warehouseId], ['IN_STOCK', w1]);
    assert.deepEqual([await onHand(item, w1), await onHand(item, w2)], ['1', '0']);
  });

  it('case 5 (serial): lỗi giữa transaction chuyển kho → rollback serial, balance, document', async () => {
    const item = await newItem();
    await receive(item, ['F1']);
    const docsBefore = (await h.query('SELECT count(*)::int AS n FROM inventory_documents'))[0].n;
    h.faults.set('posting.after_movements');
    const r = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '1', serials: ['F1'] }] });
    h.faults.clear();
    assert.equal(r.status, 500);
    const s = await serial(item, 'F1');
    assert.deepEqual([s.status, s.warehouseId], ['IN_STOCK', w1]);
    assert.equal((await h.query('SELECT count(*)::int AS n FROM inventory_documents'))[0].n, docsBefore);
    assert.equal((await h.query('SELECT count(*)::int AS n FROM stock_movement_serials WHERE serial_id = $1', [s.id]))[0].n, 1);
    assert.deepEqual([await onHand(item, w1), await onHand(item, w2)], ['1', '0']);
  });

  it('ledger serial append-only; app không có quyền kho không thấy serial (404)', async () => {
    await assert.rejects(h.query('UPDATE stock_movement_serials SET to_status = $1', ['LOST']));
    const item = await newItem();
    await receive(item, ['V1']);
    const s = await serial(item, 'V1');
    const limited = await h.client({ appCode: 'pos', tenantCode: 't1', allWarehouses: false });
    assert.equal((await limited.get('/v1/serials/' + s.id)).status, 404);
    assert.deepEqual((await limited.get('/v1/serials?itemId=' + item)).body.data, []);
  });

  it('I-08 + reconciliation: dữ liệu chuẩn PASSED; sửa trạng thái serial bằng SQL → SERIAL_COUNT_MISMATCH + ORPHAN_SERIAL_STATE', async () => {
    const ok = await new ReconciliationService(h.created.db).run();
    assert.equal(ok.status, 'PASSED', JSON.stringify(ok.issues));
    const item = await newItem();
    await receive(item, ['Z1', 'Z2']);
    await h.query("UPDATE inventory_serials SET status = 'LOST', warehouse_id = NULL WHERE item_id = $1 AND serial_number = 'Z1'", [item]);
    const bad = await new ReconciliationService(h.created.db).run();
    assert.equal(bad.status, 'FAILED');
    const count = bad.issues.find((i) => i.issueType === 'SERIAL_COUNT_MISMATCH');
    assert.ok(count, JSON.stringify(bad.issues));
    assert.deepEqual([count.itemId, count.warehouseId, count.expected, count.actual], [item, w1, '1', '2']);
    assert.ok(bad.issues.some((i) => i.issueType === 'ORPHAN_SERIAL_STATE' && i.itemId === item));
    await h.query("UPDATE inventory_serials SET status = 'IN_STOCK', warehouse_id = $2 WHERE item_id = $1 AND serial_number = 'Z1'", [item, w1]);
  });
});
