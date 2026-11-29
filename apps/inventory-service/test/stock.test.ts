import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, type Api, type Harness } from './support/harness.js';

describe('stock operations (P1-07 … P1-12)', () => {
  let h: Harness;
  let canteen: Api;
  let vending: Api;
  let w1: string;
  let w2: string;

  const newItem = async (sku: string, extra: Record<string, unknown> = {}) => {
    const r = await canteen.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const onHand = async (api: Api, warehouseId: string, ref: string) => {
    const r = await api.get('/v1/stock/balances?warehouseId=' + warehouseId + '&' + ref + '&includeZero=true');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.totals.onHand as string;
  };

  before(async () => {
    h = await createHarness();
    canteen = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    vending = await h.client({ appCode: 'vending', tenantCode: 't1' });
    w1 = (await canteen.post('/v1/warehouses', { code: 'W1', name: 'Kho tổng', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await canteen.post('/v1/warehouses', { code: 'W2', name: 'Kho chi nhánh', warehouseType: 'BRANCH' })).body.id;
    await h.admin.grantWarehouse({ appCode: 'vending', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ', 'WRITE'] });
  });
  after(async () => h?.close());

  it('warehouse: trùng code → 409; PATCH sai version → 409 VERSION_CONFLICT; audit được ghi', async () => {
    const dup = await canteen.post('/v1/warehouses', { code: 'W1', name: 'x', warehouseType: 'STORE' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'ALREADY_EXISTS');
    const stale = await canteen.patch('/v1/warehouses/' + w2, { version: 99, name: 'Mới' });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
    const ok = await canteen.patch('/v1/warehouses/' + w2, { version: 1, name: 'Chi nhánh 2' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.version, 2);
    const audits = await h.query("SELECT action FROM audit_logs WHERE resource_id = $1 ORDER BY seq", [w2]);
    assert.deepEqual(audits.map((a) => a.action), ['warehouse.created', 'warehouse.updated']);
  });

  it('quy đổi đơn vị: hộp → chai theo item, kg → g theo dimension; số lẻ ở đơn vị nguyên → 400', async () => {
    const bottle = await newItem('WATER', { baseUnit: 'bottle', unitConversions: [{ unit: 'carton', factorToBase: '24' }] });
    const r = await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: bottle, quantity: '2', unit: 'carton' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.movements[0].quantity, '48');
    const sugar = await newItem('SUGAR', { baseUnit: 'g' });
    const s = await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: sugar, quantity: '1.5', unit: 'kg' }] });
    assert.equal(s.body.movements[0].quantity, '1500');
    const frac = await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: bottle, quantity: '1.5' }] });
    assert.equal(frac.status, 400);
    assert.equal(frac.body.error.code, 'FRACTIONAL_QUANTITY_NOT_ALLOWED');
    assert.equal(frac.body.error.details.lineNo, 1);
    const noConv = await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: sugar, quantity: '1', unit: 'ml' }] });
    assert.equal(noConv.status, 400);
    assert.equal(noConv.body.error.code, 'UNIT_CONVERSION_NOT_FOUND');
  });

  it('case 3: xuất vượt tồn khả dụng → 409, details available, DB không đổi', async () => {
    const item = await newItem('CASE3');
    await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '10' }] });
    await h.query('UPDATE stock_balances SET reserved = 4 WHERE item_id = $1 AND warehouse_id = $2', [item, w1]);
    const docsBefore = (await h.query('SELECT count(*)::int AS n FROM inventory_documents'))[0].n;
    const r = await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '7' }] });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'INSUFFICIENT_STOCK');
    assert.deepEqual(r.body.error.details.lines[0], { lineNo: 1, itemId: item, warehouseId: w1, locationId: null, batchId: null, requested: '7', available: '6' });
    assert.equal((await h.query('SELECT count(*)::int AS n FROM inventory_documents'))[0].n, docsBefore);
    const bal = await canteen.get('/v1/stock/balances?warehouseId=' + w1 + '&itemId=' + item);
    assert.deepEqual([bal.body.data[0].onHand, bal.body.data[0].reserved, bal.body.data[0].available], ['10', '4', '6']);
    const ok = await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '6' }] });
    assert.equal(ok.status, 201);
  });

  it('case 13: hai backend map hai product khác nhau vào cùng một item → một balance', async () => {
    const item = await newItem('SHARED', { externalProductId: 'P-1' });
    const m = await vending.post('/v1/items/' + item + '/mappings', { externalProductId: 'SKU-9' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    // vending chỉ thấy mapping của mình
    assert.deepEqual(m.body.mappings.map((x: { externalProductId: string }) => x.externalProductId), ['SKU-9']);
    assert.equal((await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ externalProductId: 'P-1', quantity: '10' }] })).status, 201);
    assert.equal((await vending.post('/v1/stock/exports', { warehouseId: w1, lines: [{ externalProductId: 'SKU-9', quantity: '3' }] })).status, 201);
    assert.equal(await onHand(canteen, w1, 'externalProductId=P-1'), '7');
    assert.equal(await onHand(vending, w1, 'externalProductId=SKU-9'), '7');
    assert.equal(await onHand(canteen, w1, 'itemId=' + item), '7');
    const rows = await h.query('SELECT count(*)::int AS n FROM stock_balances WHERE item_id = $1', [item]);
    assert.equal(rows[0].n, 1);
    // canteen không dùng được mapping của vending
    const foreign = await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ externalProductId: 'SKU-9', quantity: '1' }] });
    assert.equal(foreign.status, 404);
    // itemId + externalProductId mâu thuẫn
    const other = await newItem('OTHER');
    const conflict = await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: other, externalProductId: 'P-1', quantity: '1' }] });
    assert.equal(conflict.body.error.code, 'ITEM_REFERENCE_CONFLICT');
    // externalProductId đã map tới item khác
    const inUse = await canteen.post('/v1/items/' + other + '/mappings', { externalProductId: 'P-1' });
    assert.equal(inUse.body.error.code, 'MAPPING_IN_USE');
    const avail = await vending.post('/v1/stock/availability', { warehouseId: w1, items: [{ externalProductId: 'SKU-9' }] });
    assert.equal(avail.status, 200);
    assert.deepEqual(avail.body.data[0], { itemId: item, externalProductId: 'SKU-9', warehouseId: w1, onHand: '7', reserved: '0', available: '7' });
  });

  it('chuyển kho: hai balance cập nhật cùng transaction; ledger có TRANSFER_OUT/IN', async () => {
    const item = await newItem('TRF');
    await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '10' }] });
    const t = await canteen.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '4' }] });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.deepEqual(t.body.movements.map((m: { movementType: string; quantity: string }) => [m.movementType, m.quantity]), [['TRANSFER_OUT', '-4'], ['TRANSFER_IN', '4']]);
    assert.equal(await onHand(canteen, w1, 'itemId=' + item), '6');
    assert.equal(await onHand(canteen, w2, 'itemId=' + item), '4');
    const same = await canteen.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(same.status, 400);
    const ledger = await canteen.get('/v1/ledger?itemId=' + item);
    assert.deepEqual(ledger.body.data.map((m: { movementType: string }) => m.movementType), ['TRANSFER_IN', 'TRANSFER_OUT', 'IN']);
  });

  it('điều chỉnh + DISPOSAL bắt buộc reasonCode; số chứng từ liên tục theo loại', async () => {
    const item = await newItem('ADJ');
    const a = await canteen.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'FOUND', lines: [{ itemId: item, direction: 'IN', quantity: '5' }] });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const b = await canteen.post('/v1/stock/adjustments', { warehouseId: w1, reasonCode: 'DAMAGED', lines: [{ itemId: item, direction: 'OUT', quantity: '2' }] });
    assert.equal(b.status, 201);
    const n1 = Number(a.body.document.documentNo.split('-')[2]);
    const n2 = Number(b.body.document.documentNo.split('-')[2]);
    assert.equal(n2, n1 + 1);
    assert.match(a.body.document.documentNo, /^AD-\d{4}-\d{6}$/);
    const d = await canteen.post('/v1/stock/exports', { type: 'DISPOSAL', warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(d.status, 400);
    assert.equal(await onHand(canteen, w1, 'itemId=' + item), '3');
  });

  it('case 15: reversal — về 0, gốc REVERSED, đảo lần 2 → 409, đảo khi đã xuất bớt → 409 INSUFFICIENT_STOCK', async () => {
    const item = await newItem('REV');
    const imp = await canteen.post('/v1/stock/imports', { warehouseId: w1, externalRef: { type: 'po', id: 'PO-1' }, lines: [{ itemId: item, quantity: '10' }] });
    const rev = await canteen.post('/v1/documents/' + imp.body.document.id + '/reverse', { reasonCode: 'WRONG_ENTRY' });
    assert.equal(rev.status, 201, JSON.stringify(rev.body));
    assert.equal(rev.body.document.type, 'REVERSAL');
    assert.equal(rev.body.document.reversalOfDocumentId, imp.body.document.id);
    assert.deepEqual(rev.body.movements.map((m: { movementType: string; quantity: string }) => [m.movementType, m.quantity]), [['REVERSAL_OUT', '-10']]);
    assert.equal(await onHand(canteen, w1, 'itemId=' + item), '0');
    const doc = await canteen.get('/v1/documents/' + imp.body.document.id);
    assert.equal(doc.body.status, 'REVERSED');
    assert.equal(doc.body.reversedBy.id, rev.body.document.id);
    const again = await canteen.post('/v1/documents/' + imp.body.document.id + '/reverse', { reasonCode: 'X' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'DOCUMENT_ALREADY_REVERSED');
    const revOfRev = await canteen.post('/v1/documents/' + rev.body.document.id + '/reverse', { reasonCode: 'X' });
    assert.equal(revOfRev.body.error.code, 'DOCUMENT_NOT_REVERSIBLE');

    const imp2 = await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '10' }] });
    await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4' }] });
    const blocked = await canteen.post('/v1/documents/' + imp2.body.document.id + '/reverse', { reasonCode: 'X' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'INSUFFICIENT_STOCK');
    assert.equal(await onHand(canteen, w1, 'itemId=' + item), '6');

    // đảo chuyển kho trả hàng về kho nguồn
    const t = await canteen.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '2' }] });
    const rt = await canteen.post('/v1/documents/' + t.body.document.id + '/reverse', { reasonCode: 'CANCEL' });
    assert.equal(rt.status, 201, JSON.stringify(rt.body));
    assert.equal(await onHand(canteen, w1, 'itemId=' + item), '6');
    assert.equal(await onHand(canteen, w2, 'itemId=' + item), '0');
  });

  it('I-01: đổi baseUnit sau khi có movement → 409 BASE_UNIT_LOCKED; item chưa có movement đổi được', async () => {
    const item = await newItem('LOCKED');
    await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '1' }] });
    const r = await canteen.patch('/v1/items/' + item, { version: 1, baseUnit: 'box' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'BASE_UNIT_LOCKED');
    const free = await newItem('FREE');
    const ok = await canteen.patch('/v1/items/' + free, { version: 1, baseUnit: 'box', name: 'Free box' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.baseUnit.code, 'box');
    const serial = await canteen.post('/v1/items', { sku: 'SERIALY', name: 'b', baseUnit: 'pcs', trackingType: 'BATCH_SERIAL' });
    assert.equal(serial.status, 201, JSON.stringify(serial.body));
  });

  it('kho INACTIVE chặn ghi sổ; archive khi còn tồn → 409', async () => {
    const item = await newItem('INACT');
    const w = (await canteen.post('/v1/warehouses', { code: 'W9', name: 'tạm', warehouseType: 'STORE' })).body;
    await canteen.post('/v1/stock/imports', { warehouseId: w.id, lines: [{ itemId: item, quantity: '1' }] });
    const arch = await canteen.patch('/v1/warehouses/' + w.id, { version: 1, status: 'ARCHIVED' });
    assert.equal(arch.body.error.code, 'ARCHIVE_NOT_ALLOWED');
    const off = await canteen.patch('/v1/warehouses/' + w.id, { version: 1, status: 'INACTIVE' });
    assert.equal(off.status, 200);
    const r = await canteen.post('/v1/stock/imports', { warehouseId: w.id, lines: [{ itemId: item, quantity: '1' }] });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'WAREHOUSE_NOT_ACTIVE');
  });

  it('outbox: event nghiệp vụ + low stock / out of stock được ghi cùng transaction', async () => {
    const item = await newItem('LOW', { lowStockThreshold: '5' });
    await canteen.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '10' }] });
    await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '6' }] });
    await canteen.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '4' }] });
    const events = await h.query("SELECT event_type FROM outbox_events WHERE payload->'data'->>'itemId' = $1 OR aggregate_id::text = $1 ORDER BY seq", [item]);
    assert.deepEqual(events.map((e) => e.event_type), ['inventory.item.created', 'inventory.stock.low', 'inventory.stock.out_of_stock']);
    const exported = await h.query("SELECT payload FROM outbox_events WHERE event_type = 'inventory.stock.exported' ORDER BY seq DESC LIMIT 1");
    assert.equal(exported[0].payload.version, 1);
    assert.equal(exported[0].payload.data.lines[0].quantity, '-4');
  });

  it('ledger và audit append-only: UPDATE/DELETE bị trigger chặn', async () => {
    await assert.rejects(h.query("UPDATE stock_movements SET created_by = 'x'"), /append-only/);
    await assert.rejects(h.query('DELETE FROM stock_movements'), /append-only/);
    await assert.rejects(h.query('DELETE FROM audit_logs'), /append-only/);
  });

  it('pagination cursor cho ledger và documents', async () => {
    const p1 = await canteen.get('/v1/documents?limit=2');
    assert.equal(p1.status, 200);
    assert.equal(p1.body.data.length, 2);
    assert.equal(p1.body.page.hasMore, true);
    const p2 = await canteen.get('/v1/documents?limit=2&cursor=' + p1.body.page.nextCursor);
    assert.notEqual(p2.body.data[0].id, p1.body.data[0].id);
    assert.ok(p2.body.data[0].id < p1.body.data[1].id);
    const bad = await canteen.get('/v1/documents?cursor=%%%');
    assert.equal(bad.status, 400);
  });
});
