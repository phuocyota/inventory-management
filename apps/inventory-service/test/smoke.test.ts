import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, type Api, type Harness } from './support/harness.js';

describe('smoke', () => {
  let h: Harness;
  let api: Api;
  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
  });
  after(async () => h?.close());

  it('health + luồng nhập/xuất cơ bản', async () => {
    const live = await fetch(h.baseUrl + '/health/live');
    assert.equal(live.status, 200);
    const ready = await fetch(h.baseUrl + '/health/ready');
    assert.equal(ready.status, 200, await ready.text());

    const w = await api.post('/v1/warehouses', { code: 'W1', name: 'Kho 1', warehouseType: 'CENTRAL' });
    assert.equal(w.status, 201, JSON.stringify(w.body));
    const item = await api.post('/v1/items', { sku: 'MILK', name: 'Sữa', baseUnit: 'pcs', externalProductId: 'P-1', unitConversions: [{ unit: 'box', factorToBase: '24' }] });
    assert.equal(item.status, 201, JSON.stringify(item.body));
    const imp = await api.post('/v1/stock/imports', { warehouseId: w.body.id, lines: [{ externalProductId: 'P-1', quantity: '2', unit: 'box' }] });
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    assert.equal(imp.body.movements[0].quantity, '48');
    const exp = await api.post('/v1/stock/exports', { warehouseId: w.body.id, lines: [{ itemId: item.body.id, quantity: '5' }] });
    assert.equal(exp.status, 201, JSON.stringify(exp.body));
    const bal = await api.get('/v1/stock/balances?warehouseId=' + w.body.id);
    assert.equal(bal.status, 200, JSON.stringify(bal.body));
    assert.equal(bal.body.data[0].onHand, '43');
  });
});
