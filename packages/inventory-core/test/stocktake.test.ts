import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNotFrozen,
  assertStocktakeTransition,
  DomainError,
  keyInScope,
  planSerialCountAdjustment,
  qty,
  quantityAdjustment,
  scopesOverlap,
  type SerialState,
} from '../src/index.js';

const isCode = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code;

test('keyInScope: location gồm cây con, hàng không location nằm ngoài scope location; item/lô AND', () => {
  const scope = { locationPaths: ['A/01'], itemIds: ['i1'] };
  assert.equal(keyInScope({ locationPath: 'A/01', itemId: 'i1', batchId: null }, scope), true);
  assert.equal(keyInScope({ locationPath: 'A/01/03', itemId: 'i1', batchId: null }, scope), true);
  assert.equal(keyInScope({ locationPath: 'A/010', itemId: 'i1', batchId: null }, scope), false);
  assert.equal(keyInScope({ locationPath: null, itemId: 'i1', batchId: null }, scope), false);
  assert.equal(keyInScope({ locationPath: 'A/01', itemId: 'i2', batchId: null }, scope), false);
  assert.equal(keyInScope({ locationPath: null, itemId: 'i9', batchId: null }, {}), true);
  assert.equal(keyInScope({ locationPath: null, itemId: 'i1', batchId: null }, { batchIds: ['b1'] }), false);
  assert.equal(keyInScope({ locationPath: null, itemId: 'i1', batchId: 'b1' }, { batchIds: ['b1'] }), true);
});

test('scopesOverlap: bảo thủ — chỉ tách rời khi một chiều chắc chắn rời nhau', () => {
  assert.equal(scopesOverlap({}, { itemIds: ['i1'] }), true);
  assert.equal(scopesOverlap({ itemIds: ['i1'] }, { itemIds: ['i2'] }), false);
  assert.equal(scopesOverlap({ itemIds: ['i1', 'i2'] }, { itemIds: ['i2'] }), true);
  assert.equal(scopesOverlap({ locationPaths: ['A'] }, { locationPaths: ['A/01'] }), true);
  assert.equal(scopesOverlap({ locationPaths: ['A'] }, { locationPaths: ['AB'] }), false);
  assert.equal(scopesOverlap({ locationPaths: ['A'], itemIds: ['i1'] }, { locationPaths: ['B'], itemIds: ['i1'] }), false);
  assert.equal(scopesOverlap({ batchIds: ['b1'] }, { batchIds: ['b2'] }), false);
});

test('assertStocktakeTransition: luồng hợp lệ và trạng thái cuối bất biến', () => {
  assertStocktakeTransition('DRAFT', 'START');
  assertStocktakeTransition('COUNTING', 'COUNT');
  assertStocktakeTransition('COUNTING', 'SUBMIT');
  assertStocktakeTransition('SUBMITTED', 'COMPLETE');
  assertStocktakeTransition('SUBMITTED', 'CANCEL');
  assert.throws(() => assertStocktakeTransition('DRAFT', 'COUNT'), isCode('STOCKTAKE_INVALID_STATE'));
  assert.throws(() => assertStocktakeTransition('SUBMITTED', 'COUNT'), isCode('STOCKTAKE_INVALID_STATE'));
  assert.throws(() => assertStocktakeTransition('COMPLETED', 'CANCEL'), isCode('STOCKTAKE_INVALID_STATE'));
  assert.throws(() => assertStocktakeTransition('CANCELLED', 'START'), isCode('STOCKTAKE_INVALID_STATE'));
});

test('assertNotFrozen: chân trong phạm vi BLOCK_MOVEMENTS → STOCKTAKE_IN_PROGRESS; kho/item/location khác thì qua', () => {
  const frozen = [{ id: 's1', stocktakeNo: 'ST-1', warehouseId: 'w1', scope: { locationPaths: ['A'] } }];
  const leg = (warehouseId: string, locationId: string | null, lineNo = 1) => ({ lineNo, key: { warehouseId, locationId, itemId: 'i1', batchId: null } });
  const paths = new Map([['la', 'A/01'], ['lb', 'B']]);
  assertNotFrozen([leg('w1', 'lb'), leg('w1', null), leg('w2', 'la')], paths, frozen);
  assert.throws(
    () => assertNotFrozen([leg('w1', 'lb', 1), leg('w1', 'la', 2)], paths, frozen),
    (e: unknown) => isCode('STOCKTAKE_IN_PROGRESS')(e) && JSON.stringify((e as DomainError).details) === JSON.stringify({ stocktakeId: 's1', stocktakeNo: 'ST-1', lines: [2] }),
  );
  assertNotFrozen([leg('w1', 'la')], paths, []);
});

test('quantityAdjustment: counted − system', () => {
  assert.equal(quantityAdjustment(qty(5), qty(5)), null);
  const up = quantityAdjustment(qty('2.5'), qty(4))!;
  assert.deepEqual([up.direction, up.quantity.toFixed()], ['IN', '1.5']);
  const down = quantityAdjustment(qty(10), qty(0))!;
  assert.deepEqual([down.direction, down.quantity.toFixed()], ['OUT', '10']);
});

test('planSerialCountAdjustment: MISSING còn tại key → OUT; đã rời → bỏ; UNEXPECTED mới/LOST → IN; ở nơi khác/ISSUED → xung đột', () => {
  const key = { warehouseId: 'w1', locationId: 'l1', batchId: null };
  const st = (status: SerialState['status'], warehouseId: string | null = 'w1', locationId: string | null = 'l1', batchId: string | null = null): SerialState => ({ id: 'x', status, warehouseId, locationId, batchId });
  const plan = planSerialCountAdjustment(3, key, [
    { serialNumber: 'F', expected: true, counted: true, state: st('IN_STOCK') },
    { serialNumber: 'M1', expected: true, counted: false, state: st('IN_STOCK') },
    { serialNumber: 'M2', expected: true, counted: false, state: st('ISSUED', null, null) },
    { serialNumber: 'M3', expected: true, counted: false, state: st('IN_STOCK', 'w1', 'l2') },
    { serialNumber: 'U1', expected: false, counted: true },
    { serialNumber: 'U2', expected: false, counted: true, state: st('LOST', null, null) },
    { serialNumber: 'U3', expected: false, counted: true, state: st('IN_STOCK') },
    { serialNumber: 'U4', expected: false, counted: true, state: st('IN_STOCK', 'w2', null) },
    { serialNumber: 'U5', expected: false, counted: true, state: st('ISSUED', null, null) },
  ]);
  assert.deepEqual(plan.outbound, ['M1']);
  assert.deepEqual(plan.inbound, ['U1', 'U2']);
  assert.deepEqual(plan.conflicts.map((c) => [c.serialNumber, c.reason, c.lineNo]), [['U4', 'LOCATED_ELSEWHERE', 3], ['U5', 'NOT_RECEIVABLE', 3]]);
});

test('planSerialCountAdjustment BATCH_SERIAL: serial LOST khác lô → xung đột; REGISTERED được gắn lô mới', () => {
  const key = { warehouseId: 'w1', locationId: null, batchId: 'b1' };
  const plan = planSerialCountAdjustment(1, key, [
    { serialNumber: 'A', expected: false, counted: true, state: { id: 'a', status: 'LOST', warehouseId: null, batchId: 'b2' } },
    { serialNumber: 'B', expected: false, counted: true, state: { id: 'b', status: 'REGISTERED', warehouseId: null, batchId: 'b2' } },
    { serialNumber: 'C', expected: false, counted: true, state: { id: 'c', status: 'IN_STOCK', warehouseId: 'w1', locationId: null, batchId: 'b2' } },
  ]);
  assert.deepEqual(plan.inbound, ['B']);
  assert.deepEqual(plan.conflicts.map((c) => [c.serialNumber, c.reason]), [['A', 'BATCH_MISMATCH'], ['C', 'BATCH_MISMATCH']]);
});
