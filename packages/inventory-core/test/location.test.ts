import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertLegLocations, buildLegs, DomainError, locationPath, outboundSerialProblem, pickRequired, planSerialMoves, qty, serialKey, type LocationState, type PostingLeg } from '../src/index.js';

const isCode = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code;
const loc = (id: string, extra: Partial<LocationState> = {}): LocationState => ({ id, warehouseId: 'w1', code: id.toUpperCase(), status: 'ACTIVE', isPickable: true, hasChildren: false, ...extra });
const leg = (movementType: PostingLeg['movementType'], locationId: string | null, warehouseId = 'w1'): PostingLeg => ({
  lineNo: 1,
  key: { warehouseId, locationId, itemId: 'i1', batchId: null },
  quantity: qty(1),
  movementType,
});
const check = (legs: PostingLeg[], locations: LocationState[], opts: { required?: boolean; pick?: boolean } = {}) =>
  assertLegLocations({
    documentType: 'ISSUE',
    legs,
    locations: new Map(locations.map((l) => [l.id, l])),
    locationRequired: new Map([['w1', opts.required ?? false]]),
    requirePickable: opts.pick ?? false,
  });

test('buildLegs: chân nhập dùng targetLocationId, chân xuất sourceLocationId; chuyển nội kho 2 key khác location', () => {
  const legs = buildLegs({
    documentType: 'TRANSFER',
    sourceWarehouseId: 'w1',
    targetWarehouseId: 'w1',
    lines: [{ lineNo: 1, itemId: 'i1', quantity: qty(2), sourceLocationId: 'a', targetLocationId: 'b' }],
  });
  assert.deepEqual(
    legs.map((l) => [l.movementType, l.key.warehouseId, l.key.locationId]),
    [
      ['TRANSFER_OUT', 'w1', 'a'],
      ['TRANSFER_IN', 'w1', 'b'],
    ],
  );
  const adj = buildLegs({ documentType: 'ADJUSTMENT', targetWarehouseId: 'w1', lines: [{ lineNo: 1, itemId: 'i1', quantity: qty(1), direction: 'OUT', sourceLocationId: 'a' }] });
  assert.equal(adj[0]!.key.locationId, 'a');
  const imp = buildLegs({ documentType: 'RECEIPT', targetWarehouseId: 'w1', lines: [{ lineNo: 1, itemId: 'i1', quantity: qty(1) }] });
  assert.equal(imp[0]!.key.locationId, null);
});

test('assertLegLocations: required, khác kho, trạng thái, lá, pickable', () => {
  assert.doesNotThrow(() => check([leg('IN', null)], []));
  assert.throws(() => check([leg('IN', null)], [], { required: true }), isCode('LOCATION_REQUIRED'));
  assert.throws(() => check([leg('IN', 'x')], []), isCode('NOT_FOUND'));
  assert.throws(() => check([leg('IN', 'a')], [loc('a', { warehouseId: 'w2' })]), isCode('NOT_FOUND'));
  // INACTIVE: không nhận, vẫn xuất được; ARCHIVED: không gì cả
  assert.throws(() => check([leg('IN', 'a')], [loc('a', { status: 'INACTIVE' })]), isCode('LOCATION_NOT_ACTIVE'));
  assert.throws(() => check([leg('REVERSAL_IN', 'a')], [loc('a', { status: 'INACTIVE' })]), isCode('LOCATION_NOT_ACTIVE'));
  assert.doesNotThrow(() => check([leg('OUT', 'a')], [loc('a', { status: 'INACTIVE' })]));
  assert.throws(() => check([leg('OUT', 'a')], [loc('a', { status: 'ARCHIVED' })]), isCode('LOCATION_NOT_ACTIVE'));
  // chỉ nhập vào lá
  assert.throws(() => check([leg('TRANSFER_IN', 'a')], [loc('a', { hasChildren: true })]), isCode('LOCATION_NOT_LEAF'));
  // pickable chỉ áp khi requirePickable, chỉ cho chân xuất
  assert.doesNotThrow(() => check([leg('OUT', 'a')], [loc('a', { isPickable: false })]));
  assert.throws(() => check([leg('OUT', 'a')], [loc('a', { isPickable: false })], { pick: true }), isCode('LOCATION_NOT_PICKABLE'));
  assert.doesNotThrow(() => check([leg('IN', 'a')], [loc('a', { isPickable: false })], { pick: true }));
  assert.deepEqual([pickRequired('ISSUE'), pickRequired('PRODUCTION_CONSUMPTION'), pickRequired('DISPOSAL'), pickRequired('TRANSFER'), pickRequired('RESERVATION_ISSUE')], [true, true, false, false, false]);
});

test('locationPath', () => {
  assert.equal(locationPath(null, 'A'), 'A');
  assert.equal(locationPath('A/01', '03'), 'A/01/03');
  assert.throws(() => locationPath('x'.repeat(510), 'AB'), isCode('VALIDATION_FAILED'));
});

test('serial theo location: xuất sai location → SERIAL_NOT_IN_LOCATION; chuyển nội kho cập nhật location', () => {
  const s = { id: 's1', status: 'IN_STOCK' as const, warehouseId: 'w1', locationId: 'a' };
  assert.equal(outboundSerialProblem(s, 'w1', 'a'), null);
  assert.equal(outboundSerialProblem(s, 'w1', 'b'), 'SERIAL_NOT_IN_LOCATION');
  assert.equal(outboundSerialProblem(s, 'w1', null), 'SERIAL_NOT_IN_LOCATION');
  assert.equal(outboundSerialProblem(s, 'w1'), null, 'không truyền location = không kiểm');
  assert.equal(outboundSerialProblem(s, 'w2', 'a'), 'SERIAL_NOT_IN_WAREHOUSE');
  const current = new Map([[serialKey('i1', 'SN'), s]]);
  assert.throws(
    () => planSerialMoves('ISSUE', [{ legIndex: 0, lineNo: 1, itemId: 'i1', movementType: 'OUT', warehouseId: 'w1', locationId: 'b', serials: ['SN'] }], current, () => 'x'),
    (e: unknown) => isCode('SERIAL_NOT_IN_LOCATION')(e) && JSON.stringify((e as DomainError).details).includes('"expectedLocationId":"b"'),
  );
  const moves = planSerialMoves(
    'TRANSFER',
    [
      { legIndex: 0, lineNo: 1, itemId: 'i1', movementType: 'TRANSFER_OUT', warehouseId: 'w1', locationId: 'a', serials: ['SN'] },
      { legIndex: 1, lineNo: 1, itemId: 'i1', movementType: 'TRANSFER_IN', warehouseId: 'w1', locationId: 'b', serials: ['SN'] },
    ],
    current,
    () => 'x',
  );
  assert.deepEqual(
    moves.map((m) => [m.toStatus, m.warehouseId, m.locationId]),
    [
      ['IN_TRANSIT', null, null],
      ['IN_STOCK', 'w1', 'b'],
    ],
  );
});
