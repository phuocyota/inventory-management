import { fmt, ZERO, type Qty } from './decimal.js';
import { DomainError } from './errors.js';
import { isExpired } from './batch.js';

export type AllocationStrategy = 'FIFO' | 'FEFO' | 'MANUAL';
export type BatchStatus = 'ACTIVE' | 'QUARANTINE' | 'RECALLED' | 'CLOSED';

export interface BatchCandidate {
  batchId: string;
  /** Khả dụng tại kho = onHand − reserved (đã trừ phần các dòng trước đã lấy). */
  available: Qty;
  expiresOn: string | null;
  /** Thời điểm nhận đầu tiên (FIFO), ISO. */
  receivedAt: string;
  status: BatchStatus;
}

export interface AllocationPolicy {
  today: string;
  allowExpired: boolean;
  allowedStatuses: ReadonlySet<BatchStatus>;
}

export interface Allocation {
  batchId: string;
  quantity: Qty;
}

/** Chính sách xuất theo loại chứng từ (DATABASE_DESIGN §4.1, BR-07, BR-19). */
export function outboundPolicy(documentType: string, today: string, manual: boolean): AllocationPolicy {
  const strict: AllocationPolicy = { today, allowExpired: false, allowedStatuses: new Set(['ACTIVE']) };
  switch (documentType) {
    case 'DISPOSAL':
      return { today, allowExpired: true, allowedStatuses: new Set(['ACTIVE', 'QUARANTINE', 'RECALLED']) };
    case 'SUPPLIER_RETURN':
      return { today, allowExpired: false, allowedStatuses: new Set(['ACTIVE', 'QUARANTINE', 'RECALLED']) };
    case 'TRANSFER':
    case 'ADJUSTMENT':
    case 'STOCKTAKE_ADJUSTMENT':
      // chỉ định lô tường minh = ý định rõ ràng (dời hàng cách ly/hết hạn, sửa số liệu thực tế); tự phân bổ thì chỉ lấy lô tốt
      return manual ? { today, allowExpired: true, allowedStatuses: new Set(['ACTIVE', 'QUARANTINE', 'RECALLED']) } : strict;
    default:
      return strict;
  }
}

export function isEligible(c: Pick<BatchCandidate, 'expiresOn' | 'status'>, policy: AllocationPolicy): boolean {
  return policy.allowedStatuses.has(c.status) && (policy.allowExpired || !isExpired(c.expiresOn, policy.today));
}

/** BR-08 FEFO: hạn sớm trước, lô không hạn xếp sau, hòa → nhận trước → id. FIFO: nhận trước → id. */
export function compareCandidates(strategy: 'FIFO' | 'FEFO', a: BatchCandidate, b: BatchCandidate): number {
  if (strategy === 'FEFO') {
    if (!a.expiresOn && b.expiresOn) return 1;
    if (a.expiresOn && !b.expiresOn) return -1;
    if (a.expiresOn && b.expiresOn && a.expiresOn !== b.expiresOn) return a.expiresOn < b.expiresOn ? -1 : 1;
  }
  if (a.receivedAt !== b.receivedAt) return a.receivedAt < b.receivedAt ? -1 : 1;
  return a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0;
}

export interface AutoAllocationResult {
  allocations: Allocation[];
  /** Tổng khả dụng hợp lệ (để báo lỗi thiếu hàng). */
  eligibleAvailable: Qty;
  complete: boolean;
}

/** Tự phân bổ (port planFefo của mbh, dùng decimal thay số nguyên ×10⁴). Không ném lỗi: caller quyết định khi thiếu. */
export function autoAllocate(strategy: 'FIFO' | 'FEFO', requested: Qty, candidates: BatchCandidate[], policy: AllocationPolicy): AutoAllocationResult {
  if (!requested.gt(0)) throw new DomainError('VALIDATION_FAILED', 'Số lượng phân bổ phải > 0');
  const eligible = candidates.filter((c) => c.available.gt(0) && isEligible(c, policy)).sort((a, b) => compareCandidates(strategy, a, b));
  let remaining = requested;
  let eligibleAvailable = ZERO;
  const allocations: Allocation[] = [];
  for (const c of eligible) {
    eligibleAvailable = eligibleAvailable.add(c.available);
    if (remaining.gt(0)) {
      const take = c.available.lt(remaining) ? c.available : remaining;
      allocations.push({ batchId: c.batchId, quantity: take });
      remaining = remaining.sub(take);
    }
  }
  return { allocations, eligibleAvailable, complete: remaining.isZero() };
}

/**
 * BR-07: phân bổ tường minh — tổng = số lượng dòng, không trùng lô, lô hợp lệ theo chính sách.
 * Đủ tồn từng lô do planPosting kiểm tra (INSUFFICIENT_STOCK kèm batchId).
 */
export function validateManualAllocations(
  lineNo: number,
  requested: Qty,
  allocations: Allocation[],
  batches: ReadonlyMap<string, { batchNumber: string; expiresOn: string | null; status: BatchStatus }>,
  policy: AllocationPolicy,
): void {
  if (!allocations.length) throw new DomainError('BATCH_REQUIRED', 'Dòng cần phân bổ lô', { lineNo });
  const seen = new Set<string>();
  let total = ZERO;
  for (const a of allocations) {
    if (seen.has(a.batchId)) throw new DomainError('VALIDATION_FAILED', 'Trùng lô trong phân bổ', { lineNo, batchId: a.batchId });
    seen.add(a.batchId);
    if (!a.quantity.gt(0)) throw new DomainError('VALIDATION_FAILED', 'Số lượng phân bổ phải > 0', { lineNo, batchId: a.batchId });
    total = total.add(a.quantity);
    const b = batches.get(a.batchId);
    if (!b) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô của item', { lineNo, batchId: a.batchId });
    if (!policy.allowedStatuses.has(b.status)) {
      throw new DomainError('BATCH_NOT_AVAILABLE', 'Lô ' + b.batchNumber + ' đang ở trạng thái ' + b.status, { lineNo, batchId: a.batchId, status: b.status });
    }
    if (!policy.allowExpired && isExpired(b.expiresOn, policy.today)) {
      throw new DomainError('BATCH_EXPIRED', 'Lô ' + b.batchNumber + ' đã hết hạn ' + b.expiresOn, { lineNo, batchId: a.batchId, expiresOn: b.expiresOn });
    }
  }
  if (!total.eq(requested)) {
    throw new DomainError('VALIDATION_FAILED', 'Tổng phân bổ lô phải bằng số lượng dòng', { lineNo, requested: fmt(requested), allocated: fmt(total) });
  }
}
