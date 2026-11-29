import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReconciliationService } from '../src/application/reconciliation.service.js';
import { createHarness, type Api, type Harness } from './support/harness.js';

describe('reconciliation (P1-13, case 14)', () => {
  let h: Harness;
  let api: Api;
  let w1: string;
  let item: string;

  before(async () => {
    h = await createHarness();
    api = await h.client({ appCode: 'canteen', tenantCode: 't1' });
    w1 = (await api.post('/v1/warehouses', { code: 'W1', name: 'W1', warehouseType: 'CENTRAL' })).body.id;
    const w2 = (await api.post('/v1/warehouses', { code: 'W2', name: 'W2', warehouseType: 'BRANCH' })).body.id;
    item = (await api.post('/v1/items', { sku: 'R1', name: 'R1', baseUnit: 'pcs' })).body.id;
    await api.post('/v1/stock/imports', { warehouseId: w1, lines: [{ itemId: item, quantity: '10' }] });
    await api.post('/v1/stock/exports', { warehouseId: w1, lines: [{ itemId: item, quantity: '3' }] });
    const t = await api.post('/v1/stock/transfers', { sourceWarehouseId: w1, targetWarehouseId: w2, lines: [{ itemId: item, quantity: '2' }] });
    await api.post('/v1/documents/' + t.body.document.id + '/reverse', { reasonCode: 'X' });
  });
  after(async () => h?.close());

  it('dữ liệu chuẩn → PASSED', async () => {
    const r = await new ReconciliationService(h.created.db).run();
    assert.equal(r.status, 'PASSED', JSON.stringify(r.issues));
    assert.ok(r.checkedKeys >= 2);
  });

  it('sửa stock_balances bằng SQL → BALANCE_LEDGER_MISMATCH đúng expected/actual, không tự sửa', async () => {
    await h.query('UPDATE stock_balances SET on_hand = 99 WHERE item_id = $1 AND warehouse_id = $2', [item, w1]);
    const r = await new ReconciliationService(h.created.db).run();
    assert.equal(r.status, 'FAILED');
    const issue = r.issues.find((i) => i.issueType === 'BALANCE_LEDGER_MISMATCH');
    assert.ok(issue);
    assert.equal(issue.expected, '7');
    assert.equal(issue.actual, '99');
    assert.equal(issue.itemId, item);
    const stored = await h.query('SELECT issue_type, expected::text, actual::text FROM reconciliation_issues WHERE run_id = $1', [r.runId]);
    assert.deepEqual(stored, [{ issue_type: 'BALANCE_LEDGER_MISMATCH', expected: '7.000000', actual: '99.000000' }]);
    const run = await h.query('SELECT status, issue_count FROM reconciliation_runs WHERE id = $1', [r.runId]);
    assert.deepEqual(run[0], { status: 'FAILED', issue_count: 1 });
    // không tự sửa projection
    const bal = await h.query('SELECT on_hand::text FROM stock_balances WHERE item_id = $1 AND warehouse_id = $2', [item, w1]);
    assert.equal(bal[0].on_hand, '99.000000');
  });
});
