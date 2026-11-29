import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLegs,
  buildReversalLegs,
  becameOutOfStock,
  crossedBelow,
  DomainError,
  fmt,
  planPosting,
  qty,
  stockKeyString,
  type BalanceState,
} from '../src/index.js';

const W1 = 'w1';
const W2 = 'w2';
const I = 'item';
const k = (w: string) => stockKeyString({ warehouseId: w, locationId: null, itemId: I, batchId: null });
const bal = (onHand: string, reserved = '0'): BalanceState => ({ onHand: qty(onHand), reserved: qty(reserved) });

test('nhập kho cộng on hand và ghi before/after', () => {
  const legs = buildLegs({ documentType: 'RECEIPT', targetWarehouseId: W1, lines: [{ lineNo: 1, itemId: I, quantity: qty('2.5') }] });
  const plan = planPosting(legs, new Map([[k(W1), bal('10')]]));
  assert.equal(plan.movements.length, 1);
  assert.equal(fmt(plan.movements[0]!.onHandBefore), '10');
  assert.equal(fmt(plan.movements[0]!.onHandAfter), '12.5');
  assert.equal(plan.movements[0]!.movementType, 'IN');
});

test('xuất vượt available (on hand − reserved) bị từ chối với chi tiết từng dòng', () => {
  const legs = buildLegs({ documentType: 'ISSUE', sourceWarehouseId: W1, lines: [{ lineNo: 1, itemId: I, quantity: qty(7) }] });
  assert.throws(
    () => planPosting(legs, new Map([[k(W1), bal('10', '4')]])),
    (e: unknown) =>
      e instanceof DomainError &&
      e.code === 'INSUFFICIENT_STOCK' &&
      (e.details as { lines: { available: string; requested: string }[] }).lines[0]!.available === '6',
  );
});

test('nhiều dòng cùng item cộng dồn trước khi kiểm tra tồn', () => {
  const legs = buildLegs({
    documentType: 'ISSUE',
    sourceWarehouseId: W1,
    lines: [
      { lineNo: 1, itemId: I, quantity: qty(6) },
      { lineNo: 2, itemId: I, quantity: qty(5) },
    ],
  });
  assert.throws(() => planPosting(legs, new Map([[k(W1), bal('10')]])), /Không đủ tồn/);
});

test('chuyển kho sinh 2 chân và cập nhật cả 2 kho', () => {
  const legs = buildLegs({
    documentType: 'TRANSFER',
    sourceWarehouseId: W1,
    targetWarehouseId: W2,
    lines: [{ lineNo: 1, itemId: I, quantity: qty(3) }],
  });
  const plan = planPosting(legs, new Map([[k(W1), bal('3')]]));
  assert.deepEqual(plan.movements.map((m) => m.movementType), ['TRANSFER_OUT', 'TRANSFER_IN']);
  assert.equal(fmt(plan.balances.get(k(W1))!.onHand), '0');
  assert.equal(fmt(plan.balances.get(k(W2))!.onHand), '3');
});

test('reversal đảo dấu từng movement', () => {
  const legs = buildReversalLegs([
    { id: 'm1', lineNo: 1, key: { warehouseId: W1, locationId: null, itemId: I, batchId: null }, signedQuantity: '10' },
  ]);
  assert.equal(legs[0]!.movementType, 'REVERSAL_OUT');
  const plan = planPosting(legs, new Map([[k(W1), bal('10')]]));
  assert.equal(fmt(plan.movements[0]!.signedQuantity), '-10');
  assert.equal(plan.movements[0]!.reversalOfMovementId, 'm1');
  assert.throws(() => planPosting(legs, new Map([[k(W1), bal('4')]])), /Không đủ tồn/);
});

test('điều chỉnh cần direction', () => {
  assert.throws(
    () => buildLegs({ documentType: 'ADJUSTMENT', sourceWarehouseId: W1, lines: [{ lineNo: 1, itemId: I, quantity: qty(1) }] }),
    /direction/,
  );
  const legs = buildLegs({
    documentType: 'ADJUSTMENT',
    sourceWarehouseId: W1,
    lines: [{ lineNo: 1, itemId: I, quantity: qty(1), direction: 'OUT' }],
  });
  assert.equal(legs[0]!.movementType, 'ADJUST_OUT');
});

test('không có sai số float: 0.1 + 0.2 = 0.3', () => {
  const legs = buildLegs({
    documentType: 'RECEIPT',
    targetWarehouseId: W1,
    lines: [
      { lineNo: 1, itemId: I, quantity: qty('0.1') },
      { lineNo: 2, itemId: I, quantity: qty('0.2') },
    ],
  });
  assert.equal(fmt(planPosting(legs, new Map()).balances.get(k(W1))!.onHand), '0.3');
});

test('ngưỡng tồn thấp chỉ báo khi vượt ngưỡng xuống', () => {
  assert.equal(crossedBelow(qty(10), qty(4), qty(5)), true);
  assert.equal(crossedBelow(qty(4), qty(3), qty(5)), false);
  assert.equal(crossedBelow(qty(10), qty(4), null), false);
  assert.equal(becameOutOfStock(qty(1), qty(0)), true);
  assert.equal(becameOutOfStock(qty(0), qty(0)), false);
});
