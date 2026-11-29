import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoDuplicateSerials,
  deriveSerialAllocations,
  assertSerialLine,
  DomainError,
  inboundSerialAction,
  outboundSerialProblem,
  planSerialMoves,
  planSerialReversal,
  qty,
  serialKey,
  type SerialState,
} from '../src/index.js';

const isCode = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code;
let n = 0;
const newId = () => 'new-' + ++n;

test('assertSerialLine: số serial = số lượng, số lượng nguyên', () => {
  assert.doesNotThrow(() => assertSerialLine(1, qty(2), ['A', 'B']));
  assert.throws(() => assertSerialLine(1, qty(3), ['A', 'B']), isCode('SERIAL_COUNT_MISMATCH'));
  assert.throws(() => assertSerialLine(1, qty(1), undefined), isCode('SERIAL_COUNT_MISMATCH'));
  assert.throws(() => assertSerialLine(1, qty('1.5'), ['A']), isCode('FRACTIONAL_QUANTITY_NOT_ALLOWED'));
});

test('assertNoDuplicateSerials: trùng trong dòng, khác dòng cùng item; phạm vi TENANT tính cả item khác', () => {
  assert.throws(() => assertNoDuplicateSerials([{ lineNo: 1, itemId: 'i1', scope: 'ITEM', serials: ['A', 'A'] }]), (e: unknown) => {
    assert.ok(isCode('DUPLICATE_SERIAL_IN_REQUEST')(e));
    assert.deepEqual((e as DomainError).details, { serials: [{ serialNumber: 'A', lineNos: [1, 1] }] });
    return true;
  });
  assert.throws(
    () => assertNoDuplicateSerials([{ lineNo: 1, itemId: 'i1', scope: 'ITEM', serials: ['A'] }, { lineNo: 2, itemId: 'i1', scope: 'ITEM', serials: ['A'] }]),
    isCode('DUPLICATE_SERIAL_IN_REQUEST'),
  );
  assert.doesNotThrow(() => assertNoDuplicateSerials([{ lineNo: 1, itemId: 'i1', scope: 'ITEM', serials: ['A'] }, { lineNo: 2, itemId: 'i2', scope: 'ITEM', serials: ['A'] }]));
  assert.throws(
    () => assertNoDuplicateSerials([{ lineNo: 1, itemId: 'i1', scope: 'TENANT', serials: ['A'] }, { lineNo: 2, itemId: 'i2', scope: 'TENANT', serials: ['A'] }]),
    isCode('DUPLICATE_SERIAL_IN_REQUEST'),
  );
});

test('outboundSerialProblem: case 7 (kho khác) và case 8 (đã bán)', () => {
  assert.equal(outboundSerialProblem({ id: 's', status: 'IN_STOCK', warehouseId: 'w1' }, 'w1'), null);
  assert.equal(outboundSerialProblem({ id: 's', status: 'IN_STOCK', warehouseId: 'w2' }, 'w1'), 'SERIAL_NOT_IN_WAREHOUSE');
  assert.equal(outboundSerialProblem(undefined, 'w1'), 'SERIAL_NOT_IN_WAREHOUSE');
  assert.equal(outboundSerialProblem({ id: 's', status: 'ISSUED', warehouseId: null }, 'w1'), 'SERIAL_NOT_AVAILABLE');
  // P2-05 (I-04): serial đang giữ bởi reservation khác
  assert.equal(outboundSerialProblem({ id: 's', status: 'RESERVED', warehouseId: 'w1' }, 'w1'), 'SERIAL_ALREADY_RESERVED');
});

test('inboundSerialAction: nhập mới tạo; serial đã có chỉ nhận lại theo loại chứng từ', () => {
  const s = (status: SerialState['status']): SerialState => ({ id: 's', status, warehouseId: null });
  assert.equal(inboundSerialAction('RECEIPT', 'IN', undefined), 'CREATE');
  assert.equal(inboundSerialAction('RECEIPT', 'IN', s('REGISTERED')), 'UPDATE');
  assert.equal(inboundSerialAction('RECEIPT', 'IN', s('ISSUED')), 'SERIAL_ALREADY_EXISTS');
  assert.equal(inboundSerialAction('CUSTOMER_RETURN', 'IN', s('ISSUED')), 'UPDATE');
  assert.equal(inboundSerialAction('ADJUSTMENT', 'ADJUST_IN', s('LOST')), 'UPDATE');
  assert.equal(inboundSerialAction('ADJUSTMENT', 'ADJUST_IN', s('DISPOSED')), 'SERIAL_ALREADY_EXISTS');
  assert.equal(inboundSerialAction('TRANSFER', 'TRANSFER_IN', undefined), 'SERIAL_ALREADY_EXISTS');
});

test('planSerialMoves: chuyển kho OUT→IN_TRANSIT rồi IN→IN_STOCK ở kho đích; gom lỗi cùng mã', () => {
  const current = new Map<string, SerialState>([
    [serialKey('i1', 'A'), { id: 'sa', status: 'IN_STOCK', warehouseId: 'w1' }],
    [serialKey('i1', 'B'), { id: 'sb', status: 'IN_STOCK', warehouseId: 'w1' }],
  ]);
  const moves = planSerialMoves(
    'TRANSFER',
    [
      { legIndex: 0, lineNo: 1, itemId: 'i1', movementType: 'TRANSFER_OUT', warehouseId: 'w1', serials: ['A', 'B'] },
      { legIndex: 1, lineNo: 1, itemId: 'i1', movementType: 'TRANSFER_IN', warehouseId: 'w2', serials: ['A', 'B'] },
    ],
    current,
    newId,
  );
  assert.deepEqual(
    moves.map((m) => [m.legIndex, m.serialId, m.fromStatus, m.toStatus, m.warehouseId]),
    [
      [0, 'sa', 'IN_STOCK', 'IN_TRANSIT', null],
      [0, 'sb', 'IN_STOCK', 'IN_TRANSIT', null],
      [1, 'sa', 'IN_TRANSIT', 'IN_STOCK', 'w2'],
      [1, 'sb', 'IN_TRANSIT', 'IN_STOCK', 'w2'],
    ],
  );
  assert.throws(
    () => planSerialMoves('ISSUE', [{ legIndex: 0, lineNo: 1, itemId: 'i1', movementType: 'OUT', warehouseId: 'w2', serials: ['A', 'B', 'C'] }], current, newId),
    (e: unknown) => {
      assert.ok(isCode('SERIAL_NOT_IN_WAREHOUSE')(e));
      assert.equal(((e as DomainError).details as { serials: unknown[] }).serials.length, 3);
      return true;
    },
  );
  const adj = planSerialMoves('ADJUSTMENT', [{ legIndex: 0, lineNo: 1, itemId: 'i1', movementType: 'ADJUST_OUT', warehouseId: 'w1', serials: ['A'], adjustStatus: 'DAMAGED' }], current, newId);
  assert.deepEqual([adj[0]!.toStatus, adj[0]!.warehouseId], ['DAMAGED', null]);
  const imp = planSerialMoves('RECEIPT', [{ legIndex: 0, lineNo: 1, itemId: 'i1', movementType: 'IN', warehouseId: 'w1', serials: ['NEW'] }], current, newId);
  assert.equal(imp[0]!.created, true);
  assert.equal(imp[0]!.fromStatus, null);
});

test('planSerialReversal: đảo theo seq giảm dần, serial mới → REGISTERED; serial đã đổi sau chứng từ → SERIAL_NOT_AVAILABLE', () => {
  const rows = [
    { reversalLegIndex: 1, lineNo: 1, itemId: 'i1', serialId: 'sa', serialNumber: 'A', movementId: 'm-out', seq: '10', fromStatus: 'IN_STOCK' as const, toStatus: 'IN_TRANSIT' as const, warehouseId: 'w1' },
    { reversalLegIndex: 0, lineNo: 1, itemId: 'i1', serialId: 'sa', serialNumber: 'A', movementId: 'm-in', seq: '11', fromStatus: 'IN_TRANSIT' as const, toStatus: 'IN_STOCK' as const, warehouseId: 'w2' },
  ];
  const ok = planSerialReversal(rows, new Map([['sa', { id: 'sa', status: 'IN_STOCK', warehouseId: 'w2', lastMovementId: 'm-in' }]]));
  assert.deepEqual(
    ok.map((m) => [m.legIndex, m.fromStatus, m.toStatus, m.warehouseId]),
    [
      [0, 'IN_STOCK', 'IN_TRANSIT', null],
      [1, 'IN_TRANSIT', 'IN_STOCK', 'w1'],
    ],
  );
  assert.throws(() => planSerialReversal(rows, new Map([['sa', { id: 'sa', status: 'ISSUED', warehouseId: null, lastMovementId: 'm-later' }]])), isCode('SERIAL_NOT_AVAILABLE'));
  // cùng trạng thái nhưng đã sang kho khác
  assert.throws(() => planSerialReversal(rows, new Map([['sa', { id: 'sa', status: 'IN_STOCK', warehouseId: 'w3', lastMovementId: 'm-x' }]])), isCode('SERIAL_NOT_AVAILABLE'));
  const created = planSerialReversal(
    [{ reversalLegIndex: 0, lineNo: 1, itemId: 'i1', serialId: 'sn', serialNumber: 'N', movementId: 'm1', seq: '5', fromStatus: null, toStatus: 'IN_STOCK', warehouseId: 'w1' }],
    new Map([['sn', { id: 'sn', status: 'IN_STOCK', warehouseId: 'w1', lastMovementId: 'm1' }]]),
  );
  assert.deepEqual([created[0]!.toStatus, created[0]!.warehouseId], ['REGISTERED', null]);
});

test('P2-04 deriveSerialAllocations: gom serial theo lô; client gửi lô lệch → SERIAL_BATCH_MISMATCH; serial sai kho báo lỗi serial trước', () => {
  const st = new Map<string, SerialState>([
    ['A', { id: 'a', status: 'IN_STOCK', warehouseId: 'w1', batchId: 'b1' }],
    ['B', { id: 'b', status: 'IN_STOCK', warehouseId: 'w1', batchId: 'b2' }],
    ['C', { id: 'c', status: 'IN_STOCK', warehouseId: 'w1', batchId: 'b1' }],
    ['D', { id: 'd', status: 'IN_STOCK', warehouseId: 'w2', batchId: 'b1' }],
  ]);
  const r = deriveSerialAllocations(1, 'w1', ['A', 'B', 'C'], st);
  assert.deepEqual(r.allocations.map((a) => [a.batchId, a.quantity.toString()]), [['b1', '2'], ['b2', '1']]);
  assert.deepEqual([...r.batchOf], [['A', 'b1'], ['B', 'b2'], ['C', 'b1']]);
  assert.doesNotThrow(() => deriveSerialAllocations(1, 'w1', ['A', 'B', 'C'], st, [{ batchId: 'b2', quantity: qty(1) }, { batchId: 'b1', quantity: qty(2) }]));
  assert.throws(() => deriveSerialAllocations(1, 'w1', ['A', 'C'], st, [{ batchId: 'b2', quantity: qty(2) }]), isCode('SERIAL_BATCH_MISMATCH'));
  assert.throws(() => deriveSerialAllocations(1, 'w1', ['A', 'B'], st, [{ batchId: 'b1', quantity: qty(2) }]), isCode('SERIAL_BATCH_MISMATCH'));
  assert.throws(() => deriveSerialAllocations(1, 'w1', ['A', 'D'], st, [{ batchId: 'b9', quantity: qty(2) }]), isCode('SERIAL_NOT_IN_WAREHOUSE'));
  assert.throws(() => deriveSerialAllocations(1, 'w1', ['X'], st), isCode('SERIAL_NOT_IN_WAREHOUSE'));
});

test('P2-04 planSerialMoves BATCH_SERIAL: serial mới gắn lô chân; serial có sẵn khác lô → SERIAL_BATCH_MISMATCH; REGISTERED được gắn lại lô', () => {
  const created = planSerialMoves('RECEIPT', [{ legIndex: 0, lineNo: 1, itemId: 'i', movementType: 'IN', warehouseId: 'w1', serials: ['N1'], batchId: 'b1' }], new Map(), newId);
  assert.equal(created[0]!.batchId, 'b1');
  const issued = new Map<string, SerialState>([[serialKey('i', 'R1'), { id: 'r1', status: 'ISSUED', warehouseId: null, batchId: 'b1' }]]);
  const ret = (batchId: string) => planSerialMoves('CUSTOMER_RETURN', [{ legIndex: 0, lineNo: 1, itemId: 'i', movementType: 'IN', warehouseId: 'w1', serials: ['R1'], batchId }], issued, newId);
  assert.throws(() => ret('b2'), (e: unknown) => {
    assert.ok(isCode('SERIAL_BATCH_MISMATCH')(e));
    assert.deepEqual((e as DomainError).details, { serials: [{ lineNo: 1, serialNumber: 'R1', status: 'ISSUED', warehouseId: null, batchId: 'b1', expectedBatchId: 'b2' }] });
    return true;
  });
  assert.equal(ret('b1')[0]!.batchId, 'b1');
  const reg = new Map<string, SerialState>([[serialKey('i', 'G1'), { id: 'g1', status: 'REGISTERED', warehouseId: null, batchId: 'b1' }]]);
  const moved = planSerialMoves('RECEIPT', [{ legIndex: 0, lineNo: 1, itemId: 'i', movementType: 'IN', warehouseId: 'w1', serials: ['G1'], batchId: 'b2' }], reg, newId);
  assert.deepEqual([moved[0]!.created, moved[0]!.batchId], [false, 'b2']);
  // chân xuất: serial phải thuộc lô của chân; chuyển kho giữ lô
  const inStock = new Map<string, SerialState>([[serialKey('i', 'S1'), { id: 's1', status: 'IN_STOCK', warehouseId: 'w1', batchId: 'b1' }]]);
  assert.throws(
    () => planSerialMoves('ISSUE', [{ legIndex: 0, lineNo: 1, itemId: 'i', movementType: 'OUT', warehouseId: 'w1', serials: ['S1'], batchId: 'b2' }], inStock, newId),
    isCode('SERIAL_BATCH_MISMATCH'),
  );
  const tr = planSerialMoves(
    'TRANSFER',
    [
      { legIndex: 0, lineNo: 1, itemId: 'i', movementType: 'TRANSFER_OUT', warehouseId: 'w1', serials: ['S1'], batchId: 'b1' },
      { legIndex: 1, lineNo: 1, itemId: 'i', movementType: 'TRANSFER_IN', warehouseId: 'w2', serials: ['S1'], batchId: 'b1' },
    ],
    inStock,
    newId,
  );
  assert.deepEqual(tr.map((m) => [m.toStatus, m.warehouseId, m.batchId]), [['IN_TRANSIT', null, 'b1'], ['IN_STOCK', 'w2', 'b1']]);
  // item SERIAL (không batchId trên chân): không kiểm lô
  assert.equal(planSerialMoves('ISSUE', [{ legIndex: 0, lineNo: 1, itemId: 'i', movementType: 'OUT', warehouseId: 'w1', serials: ['S1'] }], inStock, newId).length, 1);
});
