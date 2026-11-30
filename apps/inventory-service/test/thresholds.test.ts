import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, type Api, type Harness } from './support/harness.js';

/** P3-04: low / out-of-stock chỉ phát khi vượt ngưỡng xuống (trước ≥, sau <) — không spam khi tồn dao động dưới ngưỡng. */
describe('low / out-of-stock events (P3-04)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let w2: string;

  const ok = (r: { status: number; body: any }) => {
    assert.ok(r.status >= 200 && r.status < 300, r.status + ' ' + JSON.stringify(r.body));
    return r.body;
  };
  const newItem = async (sku: string, extra: Record<string, unknown> = {}) =>
    ok(await api.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', ...extra })).id as string;
  const imp = (warehouseId: string, itemId: string, quantity: string, extra: Record<string, unknown> = {}) =>
    api.post('/v1/stock/imports', { warehouseId, lines: [{ itemId, quantity, ...extra }] }).then(ok);
  const exp = (warehouseId: string, itemId: string, quantity: string, extra: Record<string, unknown> = {}) =>
    api.post('/v1/stock/exports', { warehouseId, lines: [{ itemId, quantity, ...extra }] }).then(ok);
  const levelEvents = async (itemId: string) =>
    (
      await h.query(
        "SELECT event_type, payload FROM outbox_events WHERE event_type IN ('inventory.stock.low', 'inventory.stock.out_of_stock') AND aggregate_id::text = $1 ORDER BY seq",
        [itemId],
      )
    ).map((e: any) => ({ type: e.event_type.replace('inventory.stock.', ''), w: e.payload.data.warehouseId, before: e.payload.data.onHandBefore, after: e.payload.data.onHand }));

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = ok(await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' })).id;
    w2 = ok(await api.post('/v1/warehouses', { code: 'W2', name: 'Kho 2', warehouseType: 'BRANCH' })).id;
  });
  after(async () => h?.close());

  it('dao động dưới ngưỡng không phát lại; hồi lên ≥ ngưỡng rồi rơi lại phát lần mới; payload có ngưỡng + tồn trước/sau', async () => {
    const item = await newItem('OSC', { lowStockThreshold: '5' });
    await imp(w1, item, '10');
    await exp(w1, item, '6'); // 10 → 4: LOW
    await exp(w1, item, '1'); // 3
    await imp(w1, item, '1'); // 4
    await exp(w1, item, '2'); // 2
    assert.deepEqual(await levelEvents(item), [{ type: 'low', w: w1, before: '10', after: '4' }]);
    await imp(w1, item, '3'); // 5 = ngưỡng (chưa low)
    await exp(w1, item, '1'); // 4: LOW lần 2
    await exp(w1, item, '4'); // 0: OUT
    await imp(w1, item, '1'); // 1
    await exp(w1, item, '1'); // 0: OUT lần 2
    assert.deepEqual(
      (await levelEvents(item)).map((e) => e.type + ':' + e.before + '→' + e.after),
      ['low:10→4', 'low:5→4', 'out_of_stock:4→0', 'out_of_stock:1→0'],
    );
    const [first] = await h.query("SELECT payload FROM outbox_events WHERE event_type = 'inventory.stock.low' AND aggregate_id::text = $1 ORDER BY seq LIMIT 1", [item]);
    assert.equal(first.payload.data.threshold, '5');
    assert.equal(first.payload.data.itemId, item);
  });

  it('nhiều dòng cùng item trong một chứng từ tính theo tổng trước/sau cả chứng từ: 10 → 0 chỉ phát out_of_stock một lần', async () => {
    const item = await newItem('MULTI', { lowStockThreshold: '5' });
    await imp(w1, item, '10');
    ok(await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '6' }, { itemId: item, quantity: '4' }] }));
    assert.deepEqual(await levelEvents(item), [{ type: 'out_of_stock', w: w1, before: '10', after: '0' }]);
  });

  it('chuyển nội kho giữa location không đổi tổng kho → không phát; chuyển kho chỉ phát cho kho nguồn', async () => {
    const item = await newItem('LOCX', { lowStockThreshold: '5' });
    const la = ok(await api.post('/v1/warehouses/' + w1 + '/locations', { code: 'A', locationType: 'BIN' })).id;
    const lb = ok(await api.post('/v1/warehouses/' + w1 + '/locations', { code: 'B', locationType: 'BIN' })).id;
    await imp(w1, item, '6', { locationId: la });
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w1, lines: [{ itemId: item, quantity: '6', sourceLocationId: la, targetLocationId: lb }] }));
    assert.deepEqual(await levelEvents(item), []);
    ok(await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '2', sourceLocationId: lb }] }));
    assert.deepEqual(await levelEvents(item), [{ type: 'low', w: w1, before: '6', after: '4' }]);
  });

  it('ngưỡng theo kho ghi đè ngưỡng item; giữ hàng (reservation) không đổi on_hand → không phát', async () => {
    const item = await newItem('OVR', { lowStockThreshold: '5' });
    ok(await api.req('PUT', '/v1/items/' + item + '/warehouses/' + w2 + '/settings', { body: { lowStockThreshold: '20' } }));
    await imp(w1, item, '10');
    await imp(w2, item, '25');
    ok(await api.post('/v1/reservations', { warehouseId: w1, lines: [{ itemId: item, quantity: '8' }] }));
    await exp(w1, item, '2'); // 10 → 8 (≥ 5): không phát dù available chỉ còn 0
    await exp(w2, item, '6'); // 25 → 19 < 20 (ngưỡng kho): LOW
    assert.deepEqual(await levelEvents(item), [{ type: 'low', w: w2, before: '25', after: '19' }]);
  });

  it('đảo chứng từ nhập đưa tồn xuống dưới ngưỡng cũng là ghi sổ → phát', async () => {
    const item = await newItem('REV', { lowStockThreshold: '5' });
    await imp(w1, item, '3');
    const doc = await imp(w1, item, '4'); // 7
    ok(await api.post('/v1/documents/' + doc.document.id + '/reverse', { reasonCode: 'WRONG_ENTRY' }));
    assert.deepEqual(await levelEvents(item), [{ type: 'low', w: w1, before: '7', after: '3' }]);
  });
});
