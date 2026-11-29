import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, type Api, type Harness } from './support/harness.js';

describe('concurrency & rollback (P1-14)', () => {
  let h: Harness;
  let a: Api;
  let b: Api;
  let w1: string;
  let w2: string;

  const item = async (sku: string, qty: string, warehouseId = w1) => {
    const r = await a.post('/v1/items', { sku, name: sku, baseUnit: 'pcs', externalProductId: 'A-' + sku });
    await b.post('/v1/items/' + r.body.id + '/mappings', { externalProductId: 'B-' + sku });
    if (qty !== '0') assert.equal((await a.post('/v1/stock/imports', { warehouseId, lines: [{ itemId: r.body.id, quantity: qty }] })).status, 201);
    return r.body.id as string;
  };
  const balance = async (itemId: string, warehouseId: string) =>
    (await h.query('SELECT on_hand FROM stock_balances WHERE item_id = $1 AND warehouse_id = $2', [itemId, warehouseId]))[0]?.on_hand ?? null;
  const count = async (table: string) => (await h.query('SELECT count(*)::int AS n FROM ' + table))[0].n as number;

  before(async () => {
    h = await createHarness();
    a = await h.client({ appCode: 'backend-a', tenantCode: 't1', allWarehouses: true });
    b = await h.client({ appCode: 'backend-b', tenantCode: 't1', allWarehouses: true });
    w1 = (await a.post('/v1/warehouses', { code: 'W1', name: 'W1', warehouseType: 'CENTRAL' })).body.id;
    w2 = (await a.post('/v1/warehouses', { code: 'W2', name: 'W2', warehouseType: 'BRANCH' })).body.id;
  });
  after(async () => h?.close());

  it('case 1: hai backend xuất song song 20 × 1 từ tồn 10 → đúng 10 thành công, không âm, không deadlock', async () => {
    const id = await item('HOT', '10');
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? b : a).post('/v1/stock/exports', { warehouseId: w1, lines: [{ externalProductId: (i % 2 ? 'B-' : 'A-') + 'HOT', quantity: '1' }] }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    assert.equal(statuses.filter((s) => s === 201).length, 10, JSON.stringify(results.filter((r) => r.status !== 201 && r.status !== 409).map((r) => r.body)));
    assert.equal(statuses.filter((s) => s === 409).length, 10);
    for (const r of results.filter((x) => x.status === 409)) assert.equal(r.body.error.code, 'INSUFFICIENT_STOCK');
    assert.equal(await balance(id, w1), '0.000000');
    const sum = await h.query("SELECT sum(quantity)::text AS s FROM stock_movements WHERE item_id = $1 AND movement_type = 'OUT'", [id]);
    assert.equal(Number(sum[0].s), -10);
    const chain = await h.query('SELECT on_hand_before, on_hand_after FROM stock_movements WHERE item_id = $1 ORDER BY seq', [id]);
    for (let i = 1; i < chain.length; i++) assert.equal(chain[i].on_hand_before, chain[i - 1].on_hand_after);
  });

  it('case 2: 10 request song song cùng Idempotency-Key → 1 chứng từ, response giống nhau; khác payload → 409', async () => {
    const id = await item('IDEM', '100');
    const body = { warehouseId: w1, lines: [{ itemId: id, quantity: '3' }] };
    const docsBefore = await count('inventory_documents');
    const results = await Promise.all(Array.from({ length: 10 }, () => a.post('/v1/stock/exports', body, 'order-ORD123-export')));
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.body)));
    assert.equal(new Set(results.map((r) => r.body.document.id)).size, 1);
    assert.equal(results.filter((r) => r.headers.get('idempotent-replayed') === 'true').length, 9);
    assert.equal(await count('inventory_documents'), docsBefore + 1);
    assert.equal(await balance(id, w1), '97.000000');
    const reused = await a.post('/v1/stock/exports', { ...body, lines: [{ itemId: id, quantity: '4' }] }, 'order-ORD123-export');
    assert.equal(reused.status, 409);
    assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    // key thuộc phạm vi app: app khác dùng cùng key là request độc lập
    const other = await b.post('/v1/stock/exports', body, 'order-ORD123-export');
    assert.equal(other.status, 201);
    assert.notEqual(other.body.document.id, results[0]!.body.document.id);
  });

  it('case 5: lỗi giữa transaction chuyển kho → rollback toàn bộ (balances, document, outbox, idempotency)', async () => {
    const id = await item('TRF-FAIL', '10');
    const before = { docs: await count('inventory_documents'), mv: await count('stock_movements'), outbox: await count('outbox_events'), keys: await count('idempotency_keys') };
    h.faults.set('posting.after_movements');
    const body = { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: id, quantity: '4' }] };
    const r = await a.post('/v1/stock/transfers', body, 'trf-1');
    h.faults.clear();
    assert.equal(r.status, 500);
    assert.equal(r.body.error.code, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(r.body).includes('fault injected'), 'không lộ chi tiết lỗi nội bộ');
    assert.equal(await balance(id, w1), '10.000000');
    assert.equal(await balance(id, w2), null);
    assert.deepEqual(
      { docs: await count('inventory_documents'), mv: await count('stock_movements'), outbox: await count('outbox_events'), keys: await count('idempotency_keys') },
      before,
    );
    const retry = await a.post('/v1/stock/transfers', body, 'trf-1');
    assert.equal(retry.status, 201);
    assert.equal(await balance(id, w2), '4.000000');
  });

  it('case 12: lỗi khi ghi stock movement → rollback, idempotency key không lưu, retry thành công', async () => {
    const id = await item('LEDGER-FAIL', '5');
    h.faults.set('ledger.append');
    const body = { warehouseId: w1, lines: [{ itemId: id, quantity: '2' }] };
    const r = await a.post('/v1/stock/exports', body, 'exp-ledger-fail');
    h.faults.clear();
    assert.equal(r.status, 500);
    assert.equal((await h.query("SELECT count(*)::int AS n FROM idempotency_keys WHERE idempotency_key = 'exp-ledger-fail'"))[0].n, 0);
    assert.equal(await balance(id, w1), '5.000000');
    const retry = await a.post('/v1/stock/exports', body, 'exp-ledger-fail');
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get('idempotent-replayed'), null);
    assert.equal(await balance(id, w1), '3.000000');
  });

  it('chuyển kho chéo chiều song song (W1→W2 và W2→W1) không deadlock', async () => {
    const x = await item('X-CROSS', '50', w1);
    await a.post('/v1/stock/imports', { warehouseId: w2, lines: [{ itemId: x, quantity: '50' }] });
    const y = await item('Y-CROSS', '50', w1);
    await a.post('/v1/stock/imports', { warehouseId: w2, lines: [{ itemId: y, quantity: '50' }] });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        a.post('/v1/stock/transfers', {
          sourceWarehouseId: i % 2 ? w1 : w2,
          targetWarehouseId: i % 2 ? w2 : w1,
          lines: i % 2 ? [{ itemId: x, quantity: '1' }, { itemId: y, quantity: '1' }] : [{ itemId: y, quantity: '1' }, { itemId: x, quantity: '1' }],
        }),
      ),
    );
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.body?.error)));
    assert.equal(await balance(x, w1), '50.000000');
    assert.equal(await balance(y, w2), '50.000000');
  });
});
