import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  assertBatchMetadataMatches,
  autoAllocate,
  buildLegs,
  DomainError,
  fmt,
  isExpired,
  localDate,
  outboundPolicy,
  qty,
  resolveNewBatchDates,
  validateManualAllocations,
  type BatchCandidate,
} from '../src/index.js';

const today = '2026-10-20';
const lot = (batchId: string, available: string | number, expiresOn: string | null, receivedAt = '2026-10-01T00:00:00.000Z', status: BatchCandidate['status'] = 'ACTIVE'): BatchCandidate => ({
  batchId,
  available: qty(available),
  expiresOn,
  receivedAt,
  status,
});
const plain = (r: { allocations: { batchId: string; quantity: ReturnType<typeof qty> }[] }) => r.allocations.map((a) => ({ batchId: a.batchId, quantity: fmt(a.quantity) }));
const strict = outboundPolicy('ISSUE', today, false);
const isCode = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code;

// ---- port từ mbh src/modules/stock/fefo.spec.ts ----
test('FEFO: hạn sớm trước, hòa → nhận trước → id; lô không hạn xếp cuối; không sửa input', () => {
  const lots = [lot('undated', 5, null), lot('b', 3, '2026-10-22'), lot('a', 2, '2026-10-22'), lot('early', 1, '2026-10-20'), lot('old', 1, '2026-10-22', '2026-09-01T00:00:00.000Z')];
  const before = JSON.stringify(lots);
  const r = autoAllocate('FEFO', qty(8), lots, strict);
  assert.deepEqual(plain(r), [
    { batchId: 'early', quantity: '1' },
    { batchId: 'old', quantity: '1' },
    { batchId: 'a', quantity: '2' },
    { batchId: 'b', quantity: '3' },
    { batchId: 'undated', quantity: '1' },
  ]);
  assert.equal(r.complete, true);
  assert.equal(JSON.stringify(lots), before);
});

test('FEFO: bỏ lô hết hạn và lô rỗng, lô hết hạn hôm nay vẫn dùng được, báo thiếu', () => {
  const r = autoAllocate('FEFO', qty(10), [lot('expired', 100, '2026-10-19'), lot('empty', 0, null), lot('today', 3, today)], strict);
  assert.deepEqual(plain(r), [{ batchId: 'today', quantity: '3' }]);
  assert.equal(r.complete, false);
  assert.equal(fmt(r.eligibleAvailable), '3');
});

test('FEFO: số thập phân không sai số dấu phẩy động', () => {
  const r = autoAllocate('FEFO', qty('0.3001'), [lot('a', '0.1', today), lot('b', '0.2001', null)], strict);
  assert.deepEqual(plain(r), [{ batchId: 'a', quantity: '0.1' }, { batchId: 'b', quantity: '0.2001' }]);
  assert.equal(r.complete, true);
});

test('số lượng phân bổ ≤ 0 bị từ chối', () => {
  assert.throws(() => autoAllocate('FEFO', qty(0), [], strict), isCode('VALIDATION_FAILED'));
  assert.throws(() => autoAllocate('FEFO', qty(-1), [], strict), isCode('VALIDATION_FAILED'));
});

// ---- mới ----
test('FIFO: theo thời điểm nhận, bỏ qua hạn dùng', () => {
  const r = autoAllocate('FIFO', qty(4), [lot('late-exp-old', 3, '2027-01-01', '2026-01-01T00:00:00.000Z'), lot('soon-exp-new', 3, '2026-10-25', '2026-06-01T00:00:00.000Z')], strict);
  assert.deepEqual(plain(r), [{ batchId: 'late-exp-old', quantity: '3' }, { batchId: 'soon-exp-new', quantity: '1' }]);
});

test('tự phân bổ bỏ lô QUARANTINE/RECALLED; DISPOSAL được lấy lô hết hạn', () => {
  const lots = [lot('q', 5, null, undefined, 'QUARANTINE'), lot('r', 5, null, undefined, 'RECALLED'), lot('exp', 2, '2026-01-01'), lot('ok', 1, null)];
  assert.deepEqual(plain(autoAllocate('FEFO', qty(1), lots, strict)), [{ batchId: 'ok', quantity: '1' }]);
  const disposal = autoAllocate('FEFO', qty(3), [lot('exp', 2, '2026-01-01'), lot('ok', 1, null)], outboundPolicy('DISPOSAL', today, false));
  assert.deepEqual(plain(disposal), [{ batchId: 'exp', quantity: '2' }, { batchId: 'ok', quantity: '1' }]);
});

test('property: tự phân bổ không vượt từng lô, tổng = min(yêu cầu, khả dụng hợp lệ), thứ tự FEFO', () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let run = 0; run < 300; run++) {
    const lots: BatchCandidate[] = [];
    const n = Math.floor(rnd() * 8);
    for (let i = 0; i < n; i++) {
      const exp = rnd() < 0.25 ? null : addDays('2026-10-10', Math.floor(rnd() * 30));
      lots.push(lot('b' + i, (Math.floor(rnd() * 100000) / 1000).toString(), exp, '2026-0' + (1 + Math.floor(rnd() * 9)) + '-01T00:00:00.000Z', rnd() < 0.15 ? 'QUARANTINE' : 'ACTIVE'));
    }
    const requested = qty((1 + Math.floor(rnd() * 200000)) / 1000);
    const r = autoAllocate('FEFO', requested, lots, strict);
    const byId = new Map(lots.map((l) => [l.batchId, l]));
    let total = qty(0);
    for (const a of r.allocations) {
      const l = byId.get(a.batchId)!;
      assert.ok(a.quantity.gt(0) && a.quantity.lte(l.available));
      assert.equal(l.status, 'ACTIVE');
      assert.ok(!isExpired(l.expiresOn, today));
      total = total.add(a.quantity);
    }
    const expected = requested.lt(r.eligibleAvailable) ? requested : r.eligibleAvailable;
    assert.equal(fmt(total), fmt(expected));
    assert.equal(r.complete, total.eq(requested));
    // mọi lô trừ lô cuối được lấy hết
    r.allocations.slice(0, -1).forEach((a) => assert.ok(a.quantity.eq(byId.get(a.batchId)!.available)));
    const exps = r.allocations.map((a) => byId.get(a.batchId)!.expiresOn ?? '9999-12-31');
    assert.deepEqual(exps, [...exps].sort());
  }
});

test('MANUAL (BR-07): tổng phải bằng số lượng, không trùng lô, lô hết hạn/cách ly bị chặn', () => {
  const batches = new Map([
    ['b1', { batchNumber: 'L1', expiresOn: '2026-12-01', status: 'ACTIVE' as const }],
    ['b2', { batchNumber: 'L2', expiresOn: '2026-10-19', status: 'ACTIVE' as const }],
    ['b3', { batchNumber: 'L3', expiresOn: null, status: 'QUARANTINE' as const }],
  ]);
  const a = (batchId: string, q: string) => ({ batchId, quantity: qty(q) });
  validateManualAllocations(1, qty(3), [a('b1', '3')], batches, strict);
  assert.throws(() => validateManualAllocations(1, qty(3), [a('b1', '2')], batches, strict), isCode('VALIDATION_FAILED'));
  assert.throws(() => validateManualAllocations(1, qty(2), [a('b1', '1'), a('b1', '1')], batches, strict), isCode('VALIDATION_FAILED'));
  assert.throws(() => validateManualAllocations(1, qty(1), [a('b2', '1')], batches, strict), isCode('BATCH_EXPIRED'));
  assert.throws(() => validateManualAllocations(1, qty(1), [a('b3', '1')], batches, strict), isCode('BATCH_NOT_AVAILABLE'));
  assert.throws(() => validateManualAllocations(1, qty(1), [a('nope', '1')], batches, strict), isCode('NOT_FOUND'));
  assert.throws(() => validateManualAllocations(1, qty(1), [], batches, strict), isCode('BATCH_REQUIRED'));
  validateManualAllocations(1, qty(2), [a('b2', '1'), a('b3', '1')], batches, outboundPolicy('DISPOSAL', today, true));
  assert.throws(() => validateManualAllocations(1, qty(1), [a('b2', '1')], batches, outboundPolicy('SUPPLIER_RETURN', today, true)), isCode('BATCH_EXPIRED'));
  validateManualAllocations(1, qty(1), [a('b3', '1')], batches, outboundPolicy('SUPPLIER_RETURN', today, true));
});

test('ngày lô (BR-04/05/15): hạn mặc định, bắt buộc hạn, mfg ≤ exp, ngày không hợp lệ', () => {
  const policy = { requireExpiryDate: true, defaultShelfLifeDays: null };
  assert.throws(() => resolveNewBatchDates({}, policy, today), isCode('EXPIRY_DATE_REQUIRED'));
  assert.deepEqual(resolveNewBatchDates({}, { requireExpiryDate: true, defaultShelfLifeDays: 7 }, today), { manufacturedOn: null, expiresOn: '2026-10-27' });
  assert.deepEqual(resolveNewBatchDates({ manufacturedOn: '2026-10-18' }, { requireExpiryDate: false, defaultShelfLifeDays: 7 }, today), { manufacturedOn: '2026-10-18', expiresOn: '2026-10-25' });
  assert.throws(() => resolveNewBatchDates({ manufacturedOn: '2026-10-21', expiresOn: '2026-10-20' }, policy, today), isCode('VALIDATION_FAILED'));
  assert.throws(() => resolveNewBatchDates({ expiresOn: '2026-02-30' }, policy, today), isCode('VALIDATION_FAILED'));
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
});

test('BR-06: nhập lại lô với ngày khác → BATCH_METADATA_CONFLICT; bỏ trống = chấp nhận', () => {
  const existing = { batchNumber: 'L1', manufacturedOn: '2026-10-01', expiresOn: '2026-12-01' };
  assertBatchMetadataMatches(existing, {});
  assertBatchMetadataMatches(existing, { expiresOn: '2026-12-01' });
  assert.throws(() => assertBatchMetadataMatches(existing, { expiresOn: '2026-12-02' }), isCode('BATCH_METADATA_CONFLICT'));
  assert.throws(() => assertBatchMetadataMatches({ ...existing, manufacturedOn: null }, { manufacturedOn: '2026-10-01' }), isCode('BATCH_METADATA_CONFLICT'));
});

test('hết hạn tính theo ngày địa phương của tenant', () => {
  const at = new Date('2026-10-19T18:30:00Z'); // 01:30 ngày 20 ở Asia/Ho_Chi_Minh
  assert.equal(localDate(at, 'Asia/Ho_Chi_Minh'), '2026-10-20');
  assert.equal(localDate(at, 'UTC'), '2026-10-19');
});

test('buildLegs: xuất theo phân bổ lô tách chân, chuyển kho giữ lô ở kho đích', () => {
  const allocations = [{ batchId: 'b1', quantity: qty(2) }, { batchId: 'b2', quantity: qty(1) }];
  const out = buildLegs({ documentType: 'ISSUE', sourceWarehouseId: 'w1', lines: [{ lineNo: 1, itemId: 'i', quantity: qty(3), allocations }] });
  assert.deepEqual(out.map((l) => [l.key.batchId, fmt(l.quantity), l.movementType]), [['b1', '2', 'OUT'], ['b2', '1', 'OUT']]);
  const tr = buildLegs({ documentType: 'TRANSFER', sourceWarehouseId: 'w1', targetWarehouseId: 'w2', lines: [{ lineNo: 1, itemId: 'i', quantity: qty(3), allocations }] });
  assert.deepEqual(tr.map((l) => [l.key.warehouseId, l.key.batchId, l.movementType]), [
    ['w1', 'b1', 'TRANSFER_OUT'], ['w2', 'b1', 'TRANSFER_IN'], ['w1', 'b2', 'TRANSFER_OUT'], ['w2', 'b2', 'TRANSFER_IN'],
  ]);
  const inb = buildLegs({ documentType: 'RECEIPT', targetWarehouseId: 'w1', lines: [{ lineNo: 1, itemId: 'i', quantity: qty(3), batchId: 'b9' }] });
  assert.equal(inb[0]!.key.batchId, 'b9');
  assert.throws(() => buildLegs({ documentType: 'ISSUE', sourceWarehouseId: 'w1', lines: [{ lineNo: 1, itemId: 'i', quantity: qty(4), allocations }] }), isCode('VALIDATION_FAILED'));
});
