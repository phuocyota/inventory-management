import type { InsufficientStockLine, ReservationStatus } from '@inventory-platform/contracts';
import { fmt, ZERO, type Qty } from './decimal.js';
import { DomainError } from './errors.js';
import type { BalanceState, PostingLeg } from './posting.js';
import { stockKeyString, type StockKey } from './stock-key.js';

export type { ReservationStatus } from '@inventory-platform/contracts';

export interface ReservationPlan {
  /** reserved sau khi giữ, cho mọi key bị chạm. */
  balances: Map<string, { key: StockKey } & BalanceState>;
}

/**
 * Giữ hàng (P2-05, I-06): mỗi chân tăng reserved của đúng stock key; không vượt available = onHand − reserved
 * (cộng dồn giữa các chân cùng key). Gom mọi dòng thiếu để trả một lần (INSUFFICIENT_STOCK).
 */
export function planReservation(legs: readonly PostingLeg[], current: ReadonlyMap<string, BalanceState>): ReservationPlan {
  const balances = new Map<string, { key: StockKey } & BalanceState>();
  const shortages: InsufficientStockLine[] = [];
  for (const leg of legs) {
    if (!leg.quantity.gt(0)) throw new DomainError('VALIDATION_FAILED', 'Số lượng giữ phải > 0', { lineNo: leg.lineNo });
    const k = stockKeyString(leg.key);
    const state = balances.get(k) ?? { key: leg.key, ...(current.get(k) ?? { onHand: ZERO, reserved: ZERO }) };
    const available = state.onHand.sub(state.reserved);
    if (available.lt(leg.quantity)) {
      shortages.push({
        lineNo: leg.lineNo,
        itemId: leg.key.itemId,
        warehouseId: leg.key.warehouseId,
        locationId: leg.key.locationId,
        batchId: leg.key.batchId,
        requested: fmt(leg.quantity),
        available: fmt(available.gt(0) ? available : ZERO),
      });
    }
    balances.set(k, { ...state, reserved: state.reserved.add(leg.quantity) });
  }
  if (shortages.length) throw new DomainError('INSUFFICIENT_STOCK', 'Không đủ tồn kho khả dụng để giữ hàng', { lines: shortages });
  return { balances };
}

/** Bỏ giữ: reserved giảm đúng phần đã giữ; reserved không bao giờ âm (I-06) — lệch là lỗi dữ liệu, không âm thầm kẹp về 0. */
export function releaseReserved(reserved: Qty, quantity: Qty): Qty {
  const next = reserved.sub(quantity);
  if (next.lt(0)) throw new DomainError('INTERNAL_ERROR', 'reserved âm khi bỏ giữ hàng (projection lệch)', { reserved: fmt(reserved), quantity: fmt(quantity) });
  return next;
}

/**
 * ACTIVE → CONFIRMED | RELEASED; trạng thái cuối bất biến (RESERVATION_NOT_ACTIVE).
 * Confirm sau expiresAt → RESERVATION_EXPIRED kể cả khi job hết hạn chưa chạy. Release vẫn được sau hạn (chỉ trả hàng về).
 */
export function assertReservationTransition(
  status: ReservationStatus,
  action: 'CONFIRM' | 'RELEASE' | 'EXPIRE',
  expiresAt: Date,
  now: Date,
): void {
  if (status !== 'ACTIVE') {
    throw new DomainError('RESERVATION_NOT_ACTIVE', 'Reservation đang ở trạng thái ' + status, { status });
  }
  if (action === 'CONFIRM' && expiresAt.getTime() <= now.getTime()) {
    throw new DomainError('RESERVATION_EXPIRED', 'Reservation đã hết hạn lúc ' + expiresAt.toISOString(), { expiresAt: expiresAt.toISOString() });
  }
  if (action === 'EXPIRE' && expiresAt.getTime() > now.getTime()) {
    throw new DomainError('BUSINESS_RULE_VIOLATION', 'Reservation chưa hết hạn', { expiresAt: expiresAt.toISOString() });
  }
}

/** TTL hiệu lực: request → mặc định tenant → 900s; vượt tối đa → VALIDATION_FAILED. */
export function resolveReservationTtl(requested: number | undefined, tenantDefault: unknown, maxSeconds: number): number {
  const fallback = typeof tenantDefault === 'number' && Number.isInteger(tenantDefault) && tenantDefault > 0 ? tenantDefault : 900;
  const ttl = requested ?? Math.min(fallback, maxSeconds);
  if (ttl > maxSeconds) throw new DomainError('VALIDATION_FAILED', 'ttlSeconds tối đa ' + maxSeconds, { ttlSeconds: ttl, maxSeconds });
  return ttl;
}
