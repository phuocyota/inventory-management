import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertReservationTransition, DomainError, outboundSerialProblem, planReservation, qty, releaseReserved, resolveReservationTtl, stockKeyString, type PostingLeg } from '../src/index.js';

const isCode = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code;
const key = (batchId: string | null = null) => ({ warehouseId: 'w1', locationId: null, itemId: 'i1', batchId });
const leg = (q: string, batchId: string | null = null, lineNo = 1): PostingLeg => ({ lineNo, key: key(batchId), quantity: qty(q), movementType: 'OUT' });

test('planReservation: reserved tăng, không vượt available = onHand − reserved (cộng dồn giữa các chân cùng key)', () => {
  const current = new Map([[stockKeyString(key()), { onHand: qty(10), reserved: qty(4) }]]);
  const plan = planReservation([leg('3'), leg('3', null, 2)], current);
  assert.equal(plan.balances.get(stockKeyString(key()))!.reserved.toString(), '10');
  assert.equal(plan.balances.get(stockKeyString(key()))!.onHand.toString(), '10');
  assert.throws(() => planReservation([leg('4'), leg('3', null, 2)], current), (e: unknown) => {
    assert.ok(isCode('INSUFFICIENT_STOCK')(e));
    assert.deepEqual((e as DomainError).details, { lines: [{ lineNo: 2, itemId: 'i1', warehouseId: 'w1', locationId: null, batchId: null, requested: '3', available: '2' }] });
    return true;
  });
  assert.throws(() => planReservation([leg('1', 'b-none')], current), isCode('INSUFFICIENT_STOCK'));
});

test('releaseReserved: không bao giờ âm', () => {
  assert.equal(releaseReserved(qty(5), qty(2)).toString(), '3');
  assert.throws(() => releaseReserved(qty(1), qty(2)), isCode('INTERNAL_ERROR'));
});

test('assertReservationTransition: chỉ từ ACTIVE; confirm sau hạn → RESERVATION_EXPIRED; release sau hạn vẫn được', () => {
  const now = new Date('2026-11-29T10:00:00Z');
  const past = new Date('2026-11-29T09:59:59Z');
  const future = new Date('2026-11-29T10:15:00Z');
  assert.doesNotThrow(() => assertReservationTransition('ACTIVE', 'CONFIRM', future, now));
  assert.throws(() => assertReservationTransition('ACTIVE', 'CONFIRM', past, now), isCode('RESERVATION_EXPIRED'));
  assert.throws(() => assertReservationTransition('ACTIVE', 'CONFIRM', now, now), isCode('RESERVATION_EXPIRED'));
  assert.doesNotThrow(() => assertReservationTransition('ACTIVE', 'RELEASE', past, now));
  for (const s of ['CONFIRMED', 'RELEASED', 'EXPIRED'] as const) {
    assert.throws(() => assertReservationTransition(s, 'RELEASE', future, now), isCode('RESERVATION_NOT_ACTIVE'));
  }
  assert.doesNotThrow(() => assertReservationTransition('ACTIVE', 'EXPIRE', past, now));
  assert.throws(() => assertReservationTransition('ACTIVE', 'EXPIRE', future, now), isCode('BUSINESS_RULE_VIOLATION'));
});

test('resolveReservationTtl: request → mặc định tenant → 900; vượt tối đa → 400', () => {
  assert.equal(resolveReservationTtl(undefined, undefined, 86400), 900);
  assert.equal(resolveReservationTtl(undefined, 60, 86400), 60);
  assert.equal(resolveReservationTtl(undefined, 'x', 86400), 900);
  assert.equal(resolveReservationTtl(undefined, 999999, 3600), 3600);
  assert.equal(resolveReservationTtl(30, 60, 86400), 30);
  assert.throws(() => resolveReservationTtl(7200, undefined, 3600), isCode('VALIDATION_FAILED'));
});

test('outboundSerialProblem: serial RESERVED tại kho → SERIAL_ALREADY_RESERVED', () => {
  assert.equal(outboundSerialProblem({ id: 's', status: 'RESERVED', warehouseId: 'w1' }, 'w1'), 'SERIAL_ALREADY_RESERVED');
  assert.equal(outboundSerialProblem({ id: 's', status: 'RESERVED', warehouseId: 'w2' }, 'w1'), 'SERIAL_NOT_IN_WAREHOUSE');
  assert.equal(outboundSerialProblem({ id: 's', status: 'IN_STOCK', warehouseId: 'w1' }, 'w1'), null);
});
