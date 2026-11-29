import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, type Api, type Harness } from './support/harness.js';

describe('multi-tenancy isolation (P1-15)', () => {
  let h: Harness;
  let canteen: Api;
  let vending: Api;
  let retail: Api;
  const ids: Record<string, string> = {};

  before(async () => {
    h = await createHarness();
    canteen = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    vending = await h.client({ appCode: 'vending', tenantCode: 't1' });
    retail = await h.client({ appCode: 'retail', tenantCode: 't2' });
    ids.w1 = (await canteen.post('/v1/warehouses', { code: 'W1', name: 'W1', warehouseType: 'CENTRAL' })).body.id;
    ids.w2 = (await canteen.post('/v1/warehouses', { code: 'W2', name: 'W2', warehouseType: 'BRANCH' })).body.id;
    ids.vm = (await vending.post('/v1/warehouses', { code: 'VM1', name: 'Máy 1', warehouseType: 'VENDING_MACHINE' })).body.id;
    const item = await canteen.post('/v1/items', { sku: 'I1', name: 'I1', baseUnit: 'pcs', externalProductId: 'P-1' });
    ids.item = item.body.id;
    ids.mapping = item.body.mappings[0].id;
    ids.doc = (await canteen.post('/v1/stock/imports', { warehouseId: ids.w1, lines: [{ itemId: ids.item, quantity: '10' }] })).body.document.id;
    ids.t2w = (await retail.post('/v1/warehouses', { code: 'W1', name: 'Retail W1', warehouseType: 'STORE' })).body.id;
  });
  after(async () => h?.close());

  it('case 10: app không có grant kho → 403 cho đọc/ghi; transfer W(có) → W(không) → 403', async () => {
    const read = await vending.get('/v1/warehouses/' + ids.w1);
    assert.equal(read.status, 403);
    assert.equal(read.body.error.code, 'WAREHOUSE_ACCESS_DENIED');
    const bal = await vending.get('/v1/stock/balances?warehouseId=' + ids.w1);
    assert.equal(bal.status, 403);
    const exp = await vending.post('/v1/stock/exports', { warehouseId: ids.w1, lines: [{ itemId: ids.item, quantity: '1' }] });
    assert.equal(exp.status, 403);
    const trf = await vending.post('/v1/stock/transfers', { sourceWarehouseId: ids.vm, targetWarehouseId: ids.w1, lines: [{ itemId: ids.item, quantity: '1' }] });
    assert.equal(trf.status, 403);
    assert.deepEqual(trf.body.error.details.warehouseIds, [ids.w1]);
    const doc = await vending.get('/v1/documents/' + ids.doc);
    assert.equal(doc.status, 403);
    // danh sách chỉ gồm kho được cấp
    const list = await vending.get('/v1/warehouses');
    assert.deepEqual(list.body.data.map((w: { code: string }) => w.code), ['VM1']);
    const ledger = await vending.get('/v1/ledger');
    assert.equal(ledger.body.data.length, 0);
    // chỉ READ → không ghi được
    await h.admin.grantWarehouse({ appCode: 'vending', tenantCode: 't1', warehouseCode: 'W1', permissions: ['READ'] });
    assert.equal((await vending.get('/v1/warehouses/' + ids.w1)).status, 200);
    const w = await vending.post('/v1/stock/exports', { warehouseId: ids.w1, lines: [{ itemId: ids.item, quantity: '1' }] });
    assert.equal(w.status, 403);
    assert.equal(w.body.error.details.permission, 'WRITE');
  });

  it('case 11: ID tài nguyên của tenant khác → 404 trên mọi endpoint', async () => {
    const probes: [string, string, unknown?][] = [
      ['GET', '/v1/warehouses/' + ids.w1],
      ['PATCH', '/v1/warehouses/' + ids.w1, { version: 1, name: 'hack' }],
      ['GET', '/v1/items/' + ids.item],
      ['PATCH', '/v1/items/' + ids.item, { version: 1, name: 'hack' }],
      ['POST', '/v1/items/' + ids.item + '/mappings', { externalProductId: 'X' }],
      ['DELETE', '/v1/items/' + ids.item + '/mappings/' + ids.mapping],
      ['POST', '/v1/items/' + ids.item + '/unit-conversions', { unit: 'box', factorToBase: '2' }],
      ['PUT', '/v1/items/' + ids.item + '/warehouses/' + ids.t2w + '/settings', { lowStockThreshold: '1' }],
      ['GET', '/v1/documents/' + ids.doc],
      ['POST', '/v1/documents/' + ids.doc + '/reverse', { reasonCode: 'X' }],
      ['GET', '/v1/stock/balances?warehouseId=' + ids.w1],
      ['GET', '/v1/stock/balances?warehouseId=' + ids.t2w + '&itemId=' + ids.item],
      ['POST', '/v1/stock/imports', { warehouseId: ids.w1, lines: [{ itemId: ids.item, quantity: '1' }] }],
      ['POST', '/v1/stock/imports', { warehouseId: ids.t2w, lines: [{ itemId: ids.item, quantity: '1' }] }],
      ['POST', '/v1/stock/exports', { warehouseId: ids.t2w, lines: [{ itemId: ids.item, quantity: '1' }] }],
      ['POST', '/v1/stock/transfers', { sourceWarehouseId: ids.t2w, targetWarehouseId: ids.w1, lines: [{ itemId: ids.item, quantity: '1' }] }],
      ['POST', '/v1/stock/availability', { items: [{ itemId: ids.item }] }],
    ];
    for (const [method, p, body] of probes) {
      const r = await retail.req(method, p, { body });
      if (p.startsWith('/v1/stock/balances?warehouseId=' + ids.t2w)) {
        // kho của chính mình + item của tenant khác: không lộ dữ liệu, trả rỗng
        assert.equal(r.status, 200, method + ' ' + p);
        assert.deepEqual(r.body.data, []);
        continue;
      }
      assert.equal(r.status, 404, method + ' ' + p + ' → ' + r.status + ' ' + JSON.stringify(r.body));
      assert.equal(r.body.error.code, 'NOT_FOUND');
    }
    // tenant 2 không thấy item/chứng từ/ledger của tenant 1
    assert.deepEqual((await retail.get('/v1/items')).body.data, []);
    assert.deepEqual((await retail.get('/v1/documents')).body.data, []);
    assert.deepEqual((await retail.get('/v1/ledger')).body.data, []);
    assert.deepEqual((await retail.get('/v1/items?externalProductId=P-1')).body.data, []);
    // dữ liệu tenant 1 không bị đổi
    const bal = await canteen.get('/v1/stock/balances?warehouseId=' + ids.w1);
    assert.equal(bal.body.totals.onHand, '10');
  });

  it('case 11: dùng X-Tenant-Id của tenant không được cấp → 403', async () => {
    const t1 = await h.tenantId('t1');
    const r = await retail.withTenant(t1).get('/v1/items/' + ids.item);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'TENANT_NOT_GRANTED');
  });

  it('mapping chỉ hiển thị/xóa được bởi chính app tạo ra', async () => {
    const seen = await vending.get('/v1/items/' + ids.item);
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body.mappings, []);
    const del = await vending.req('DELETE', '/v1/items/' + ids.item + '/mappings/' + ids.mapping);
    assert.equal(del.status, 404);
    const mine = await canteen.get('/v1/items/' + ids.item);
    assert.equal(mine.body.mappings.length, 1);
  });

  it('composite FK: DB chặn tham chiếu chéo tenant kể cả khi bỏ qua tầng ứng dụng', async () => {
    const t2 = await h.tenantId('t2');
    await assert.rejects(
      h.query("INSERT INTO stock_balances (id, tenant_id, warehouse_id, item_id) VALUES (gen_random_uuid(), $1, $2, $3)", [t2, ids.t2w, ids.item]),
      /foreign key/,
    );
  });

  it('tenant SUSPENDED: chỉ cho đọc', async () => {
    await h.admin.setTenantStatus('t2', 'SUSPENDED');
    assert.equal((await retail.get('/v1/warehouses')).status, 200);
    const w = await retail.post('/v1/warehouses', { code: 'W5', name: 'x', warehouseType: 'STORE' });
    assert.equal(w.status, 403);
    assert.equal(w.body.error.code, 'TENANT_SUSPENDED');
    await h.admin.setTenantStatus('t2', 'ACTIVE');
  });
});
