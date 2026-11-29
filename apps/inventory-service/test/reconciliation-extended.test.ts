import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P2-11: R3/R4/R5/R7/R8/R9 phát hiện lệch reserved / serial / kiểm kê khi dữ liệu bị sửa bằng SQL; dữ liệu chuẩn → PASSED. */
describe('reconciliation mở rộng (P2-11)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let w2: string;
  let qItem: string;
  let bItem: string;
  let sItem: string;
  let stocktakeId: string;
  let adjustmentDocId: string;
  let reservationId: string;
  let seq = 0;

  const ok = (r: { status: number; body: unknown }, status = 201) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as any;
  };
  const newItem = async (extra: Record<string, unknown> = {}) => {
    const sku = 'X' + String(++seq).padStart(3, '0');
    return ok(await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra })).id as string;
  };
  const reconcile = () => new ReconciliationService(h.created.db).run();
  const passed = async () => {
    const r = await reconcile();
    assert.equal(r.status, 'PASSED', JSON.stringify(r.issues));
  };
  const serialId = async (sn: string) => (await h.query('SELECT id FROM inventory_serials WHERE item_id = $1 AND serial_number = $2', [sItem, sn]))[0].id as string;

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = ok(await api.post('/v1/warehouses', { code: 'W1', name: 'W1', warehouseType: 'CENTRAL' })).id;
    w2 = ok(await api.post('/v1/warehouses', { code: 'W2', name: 'W2', warehouseType: 'BRANCH' })).id;
    qItem = await newItem();
    bItem = await newItem({ trackingType: 'BATCH', requireExpiryDate: false });
    sItem = await newItem({ trackingType: 'SERIAL' });
    ok(await api.post('/v1/stock/imports', {
      warehouseId: w1,
      lines: [
        { itemId: qItem, quantity: '10' },
        { itemId: bItem, quantity: '6', batch: { batchNumber: 'L1', expiresOn: '2099-01-01' } },
        { itemId: sItem, quantity: '4', serials: ['S1', 'S2', 'S3', 'S4'] },
      ],
    }));
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: sItem, quantity: '1', serials: ['S4'] }] }));
    reservationId = ok(await api.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: sItem, quantity: '1', serials: ['S1'] }, { itemId: qItem, quantity: '2' }] })).id;
    // kiểm kê: q đếm 7 (−3), lô L1 đếm 8 (+2)
    const st = ok(await api.post('/v1/stocktakes', { warehouseId: w1, scopeType: 'ITEM', scope: { itemIds: [qItem, bItem] } }));
    const started = ok(await api.post('/v1/stocktakes/' + st.id + '/start'), 200);
    const counts = started.lines.map((l: any) => ({ lineId: l.id, countedQuantity: l.itemId === qItem ? '7' : '8' }));
    ok(await api.post('/v1/stocktakes/' + st.id + '/counts', { counts }), 200);
    ok(await api.post('/v1/stocktakes/' + st.id + '/submit'), 200);
    const done = ok(await api.post('/v1/stocktakes/' + st.id + '/complete', {}), 200);
    stocktakeId = st.id;
    adjustmentDocId = done.document.id;
  });
  after(async () => h?.close());

  it('dữ liệu chuẩn (lô + serial + reservation + kiểm kê) → PASSED', passed);

  it('R3: reserved bị sửa → RESERVED_MISMATCH (kèm location/lô trong details)', async () => {
    await h.query('UPDATE stock_balances SET reserved = 1 WHERE item_id = $1 AND warehouse_id = $2', [qItem, w1]);
    const r = await reconcile();
    assert.deepEqual(r.issues.map((i) => [i.issueType, i.itemId, i.expected, i.actual]), [['RESERVED_MISMATCH', qItem, '2', '1']]);
    assert.deepEqual(r.issues[0]!.details, { locationId: null, batchId: null });
    await h.query('UPDATE stock_balances SET reserved = 2 WHERE item_id = $1 AND warehouse_id = $2', [qItem, w1]);
    await passed();
  });

  it('R4 + R5: serial IN_STOCK bị đổi sang ISSUED → SERIAL_COUNT_MISMATCH + ORPHAN_SERIAL_STATE', async () => {
    const s2 = await serialId('S2');
    await h.query("UPDATE inventory_serials SET status = 'ISSUED', warehouse_id = NULL, location_id = NULL WHERE id = $1", [s2]);
    const r = await reconcile();
    const r4 = r.issues.filter((i) => i.issueType === 'SERIAL_COUNT_MISMATCH');
    assert.deepEqual(r4.map((i) => [i.itemId, i.warehouseId, i.expected, i.actual]), [[sItem, w1, '2', '3']]);
    assert.ok(r.issues.some((i) => i.issueType === 'ORPHAN_SERIAL_STATE' && i.serialId === s2 && i.details.historyStatus === 'IN_STOCK'), JSON.stringify(r.issues));
    assert.equal(r.issues.length, 2, JSON.stringify(r.issues));
    await h.query("UPDATE inventory_serials SET status = 'IN_STOCK', warehouse_id = $2 WHERE id = $1", [s2, w1]);
    await passed();
  });

  it('R4 + R5: serial bị chuyển kho bằng SQL → lệch số ở cả 2 kho + ORPHAN (kho khác movement cuối)', async () => {
    const s3 = await serialId('S3');
    await h.query('UPDATE inventory_serials SET warehouse_id = $2 WHERE id = $1', [s3, w2]);
    const r = await reconcile();
    const r4 = r.issues.filter((i) => i.issueType === 'SERIAL_COUNT_MISMATCH').map((i) => [i.warehouseId, i.expected, i.actual]);
    assert.deepEqual(new Set(r4.map((x) => JSON.stringify(x))), new Set([JSON.stringify([w1, '2', '3']), JSON.stringify([w2, '2', '1'])]));
    const orphan = r.issues.find((i) => i.issueType === 'ORPHAN_SERIAL_STATE');
    assert.ok(orphan && orphan.serialId === s3 && orphan.details.historyWarehouseId === w1, JSON.stringify(r.issues));
    await h.query('UPDATE inventory_serials SET warehouse_id = $2 WHERE id = $1', [s3, w1]);
    await passed();
  });

  it('R8: serial RESERVED mất liên kết reservation → ORPHAN_SERIAL_STATE; serial về IN_STOCK mà link vẫn active → ORPHAN', async () => {
    const s1 = await serialId('S1');
    // CHECK chk_serial_reserved giữ RESERVED ⇔ current_reservation_id; lệch còn lọt được là link giữ hàng bị tắt
    await h.query('UPDATE stock_reservation_serials SET active = false WHERE serial_id = $1', [s1]);
    let r = await reconcile();
    assert.deepEqual(r.issues.map((i) => [i.issueType, i.serialId, i.details.currentReservationId, i.details.linkReservationId]), [['ORPHAN_SERIAL_STATE', s1, reservationId, null]]);
    await h.query('UPDATE stock_reservation_serials SET active = true WHERE serial_id = $1', [s1]);
    await passed();
    // serial đã về IN_STOCK nhưng link + reservation vẫn ACTIVE → ORPHAN (R8) — reserved vẫn đúng nên không có R3
    await h.query("UPDATE inventory_serials SET status = 'IN_STOCK', current_reservation_id = NULL WHERE id = $1", [s1]);
    r = await reconcile();
    assert.deepEqual(r.issues.map((i) => [i.issueType, i.serialId, i.details.status]), [['ORPHAN_SERIAL_STATE', s1, 'IN_STOCK']]);
    await h.query("UPDATE inventory_serials SET status = 'RESERVED', current_reservation_id = $2 WHERE id = $1", [s1, reservationId]);
    await passed();
  });

  it('R9: số đếm kiểm kê bị sửa sau hoàn tất → STOCKTAKE_ADJUSTMENT_MISMATCH theo key', async () => {
    await h.query('UPDATE stocktake_lines SET counted_quantity = counted_quantity + 1 WHERE stocktake_id = $1 AND item_id = $2', [stocktakeId, bItem]);
    const r = await reconcile();
    assert.equal(r.issues.length, 1, JSON.stringify(r.issues));
    const i = r.issues[0]!;
    assert.deepEqual([i.issueType, i.itemId, i.warehouseId, i.expected, i.actual, i.details.check, i.details.stocktakeId], ['STOCKTAKE_ADJUSTMENT_MISMATCH', bItem, w1, '3', '2', 'QUANTITY', stocktakeId]);
    assert.ok(i.details.batchId);
    await h.query('UPDATE stocktake_lines SET counted_quantity = counted_quantity - 1 WHERE stocktake_id = $1 AND item_id = $2', [stocktakeId, bItem]);
    await passed();
  });

  it('R9: kiểm kê mất liên kết chứng từ / stocktake không COMPLETED mà có chứng từ → LINK mismatch', async () => {
    await h.query('UPDATE stocktakes SET adjustment_document_id = NULL WHERE id = $1', [stocktakeId]);
    let r = await reconcile();
    const kinds = r.issues.map((i) => [i.issueType, i.details.check]).map((x) => x.join(':')).sort();
    // chứng từ mồ côi (LINK) + 2 key có chênh lệch mà không có movement (QUANTITY)
    assert.deepEqual(kinds, ['STOCKTAKE_ADJUSTMENT_MISMATCH:LINK', 'STOCKTAKE_ADJUSTMENT_MISMATCH:QUANTITY', 'STOCKTAKE_ADJUSTMENT_MISMATCH:QUANTITY']);
    const link = r.issues.find((i) => i.details.check === 'LINK')!;
    assert.deepEqual([link.details.documentId, link.details.documentStocktakeId, link.details.adjustmentDocumentId], [adjustmentDocId, stocktakeId, null]);
    await h.query('UPDATE stocktakes SET adjustment_document_id = $2 WHERE id = $1', [stocktakeId, adjustmentDocId]);
    await passed();
    // trỏ chứng từ sang kho khác
    await h.query('UPDATE inventory_documents SET target_warehouse_id = $2 WHERE id = $1', [adjustmentDocId, w2]);
    r = await reconcile();
    assert.deepEqual(r.issues.map((i) => [i.issueType, i.details.check, i.details.documentWarehouseId]), [['STOCKTAKE_ADJUSTMENT_MISMATCH', 'LINK', w2]]);
    await h.query('UPDATE inventory_documents SET target_warehouse_id = $2 WHERE id = $1', [adjustmentDocId, w1]);
    await passed();
  });

  it('R7: thêm serial vào dòng chứng từ (append-only nên chạy cuối) → DOCUMENT_SERIAL_COUNT_MISMATCH; lưu được issue type mới', async () => {
    const [line] = await h.query("SELECT l.id, l.tenant_id FROM inventory_document_lines l JOIN inventory_documents d ON d.id = l.document_id WHERE d.document_type = 'TRANSFER' AND l.item_id = $1", [sItem]);
    await h.query('INSERT INTO inventory_document_line_serials (tenant_id, document_line_id, serial_id) VALUES ($1, $2, $3)', [line.tenant_id, line.id, await serialId('S2')]);
    await h.query('UPDATE stocktakes SET adjustment_document_id = NULL WHERE id = $1', [stocktakeId]);
    const r = await reconcile();
    const r7 = r.issues.find((i) => i.issueType === 'DOCUMENT_SERIAL_COUNT_MISMATCH');
    assert.ok(r7, JSON.stringify(r.issues));
    assert.deepEqual([r7.expected, r7.actual, r7.details.lineId], ['1', '2', line.id]);
    const stored = await h.query('SELECT DISTINCT issue_type FROM reconciliation_issues WHERE run_id = $1 ORDER BY 1', [r.runId]);
    assert.deepEqual(stored.map((s: any) => s.issue_type), ['DOCUMENT_SERIAL_COUNT_MISMATCH', 'STOCKTAKE_ADJUSTMENT_MISMATCH']);
    await h.query('UPDATE stocktakes SET adjustment_document_id = $2 WHERE id = $1', [stocktakeId, adjustmentDocId]);
  });
});
