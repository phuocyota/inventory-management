import type { DocumentType, InsufficientStockLine, MovementType } from '@inventory-platform/contracts';
import { fmt, qty, ZERO, type Qty } from './decimal.js';
import { DomainError } from './errors.js';
import { stockKeyString, type StockKey } from './stock-key.js';

export interface BalanceState {
  onHand: Qty;
  reserved: Qty;
}

/** Một "chân" ghi sổ: 1 dòng chứng từ có thể sinh 1 (nhập/xuất) hoặc 2 chân (chuyển kho). */
export interface PostingLeg {
  lineNo: number;
  key: StockKey;
  /** Luôn dương. Hướng nằm ở movementType. */
  quantity: Qty;
  movementType: MovementType;
  unitCost?: string | null;
  reversalOfMovementId?: string | null;
}

export interface PlannedMovement extends PostingLeg {
  signedQuantity: Qty;
  onHandBefore: Qty;
  onHandAfter: Qty;
}

export interface PostingPlan {
  movements: PlannedMovement[];
  /** Số dư sau ghi sổ cho mọi key bị chạm tới. */
  balances: Map<string, { key: StockKey } & BalanceState>;
}

const INBOUND: ReadonlySet<MovementType> = new Set(['IN', 'TRANSFER_IN', 'ADJUST_IN', 'REVERSAL_IN']);

export function isInbound(t: MovementType): boolean {
  return INBOUND.has(t);
}

export interface PostingLineInput {
  lineNo: number;
  itemId: string;
  quantity: Qty;
  unitCost?: string | null;
  /** Chỉ dùng cho ADJUSTMENT. */
  direction?: 'IN' | 'OUT';
  /** Lô của chân nhập (item theo lô). */
  batchId?: string | null;
  /** Phân bổ lô của chân xuất (item theo lô); tổng = quantity. Chuyển kho: lô giữ nguyên ở kho đích (BR-22). */
  allocations?: { batchId: string; quantity: Qty }[] | null;
  /** P2-07: location của chân xuất (kho nguồn) / chân nhập (kho đích). null = không location. */
  sourceLocationId?: string | null;
  targetLocationId?: string | null;
}

export interface DocumentPostingInput {
  documentType: DocumentType;
  sourceWarehouseId?: string | null;
  targetWarehouseId?: string | null;
  lines: PostingLineInput[];
}

/** Dịch chứng từ thành các chân ghi sổ; item theo lô: mỗi phân bổ lô là một chân. */
export function buildLegs(input: DocumentPostingInput): PostingLeg[] {
  const key = (warehouseId: string | null | undefined, itemId: string, batchId: string | null, locationId: string | null | undefined): StockKey => {
    if (!warehouseId) throw new DomainError('VALIDATION_FAILED', 'Thiếu kho cho chứng từ ' + input.documentType);
    return { warehouseId, locationId: locationId ?? null, itemId, batchId };
  };
  const legs: PostingLeg[] = [];
  for (const l of input.lines) {
    const unitCost = l.unitCost ?? null;
    /** Các phần (lô, số lượng) của chân xuất: không có phân bổ → một phần không lô. */
    const parts = (): { batchId: string | null; quantity: Qty }[] => {
      if (!l.allocations?.length) return [{ batchId: null, quantity: l.quantity }];
      let total = ZERO;
      for (const a of l.allocations) total = total.add(a.quantity);
      if (!total.eq(l.quantity)) throw new DomainError('VALIDATION_FAILED', 'Tổng phân bổ lô phải bằng số lượng dòng', { lineNo: l.lineNo });
      return l.allocations;
    };
    const inbound = (warehouseId: string | null | undefined, movementType: MovementType) =>
      legs.push({ lineNo: l.lineNo, quantity: l.quantity, unitCost, key: key(warehouseId, l.itemId, l.batchId ?? null, l.targetLocationId), movementType });
    const outbound = (warehouseId: string | null | undefined, movementType: MovementType) => {
      for (const p of parts()) legs.push({ lineNo: l.lineNo, quantity: p.quantity, unitCost, key: key(warehouseId, l.itemId, p.batchId, l.sourceLocationId), movementType });
    };
    switch (input.documentType) {
      case 'RECEIPT':
      case 'OPENING':
      case 'CUSTOMER_RETURN':
      case 'PRODUCTION_OUTPUT':
        inbound(input.targetWarehouseId, 'IN');
        break;
      case 'ISSUE':
      case 'DISPOSAL':
      case 'SUPPLIER_RETURN':
      case 'PRODUCTION_CONSUMPTION':
      case 'RESERVATION_ISSUE':
        outbound(input.sourceWarehouseId, 'OUT');
        break;
      case 'TRANSFER':
        for (const p of parts()) {
          legs.push({ lineNo: l.lineNo, quantity: p.quantity, unitCost, key: key(input.sourceWarehouseId, l.itemId, p.batchId, l.sourceLocationId), movementType: 'TRANSFER_OUT' });
          legs.push({ lineNo: l.lineNo, quantity: p.quantity, unitCost, key: key(input.targetWarehouseId, l.itemId, p.batchId, l.targetLocationId), movementType: 'TRANSFER_IN' });
        }
        break;
      case 'ADJUSTMENT':
      case 'STOCKTAKE_ADJUSTMENT': {
        if (!l.direction) throw new DomainError('VALIDATION_FAILED', 'Dòng điều chỉnh cần direction');
        const warehouseId = input.targetWarehouseId ?? input.sourceWarehouseId;
        if (l.direction === 'IN') inbound(warehouseId, 'ADJUST_IN');
        else outbound(warehouseId, 'ADJUST_OUT');
        break;
      }
      case 'REVERSAL':
        throw new DomainError('VALIDATION_FAILED', 'Dùng buildReversalLegs cho REVERSAL');
      default: {
        const never: never = input.documentType;
        throw new DomainError('VALIDATION_FAILED', 'Loại chứng từ không hỗ trợ: ' + String(never));
      }
    }
  }
  return legs;
}

export interface OriginalMovement {
  id: string;
  lineNo: number;
  key: StockKey;
  signedQuantity: string;
  unitCost?: string | null;
}

/** Chứng từ đảo: mỗi movement gốc sinh một movement đối dấu. */
export function buildReversalLegs(original: OriginalMovement[]): PostingLeg[] {
  return original.map((m) => {
    const q = qty(m.signedQuantity);
    return {
      lineNo: m.lineNo,
      key: m.key,
      quantity: q.abs(),
      movementType: q.gt(0) ? 'REVERSAL_OUT' : 'REVERSAL_IN',
      unitCost: m.unitCost ?? null,
      reversalOfMovementId: m.id,
    };
  });
}

/**
 * Áp các chân lên số dư hiện tại (đã được khóa).
 * - Không cho on hand âm, không cho xuất vượt available = onHand − reserved.
 * - Gom mọi dòng thiếu hàng để trả về cùng lúc.
 */
export function planPosting(legs: PostingLeg[], current: Map<string, BalanceState>): PostingPlan {
  const balances = new Map<string, { key: StockKey } & BalanceState>();
  const shortages: InsufficientStockLine[] = [];
  const movements: PlannedMovement[] = [];

  for (const leg of legs) {
    if (!leg.quantity.gt(0)) throw new DomainError('VALIDATION_FAILED', 'Số lượng ghi sổ phải > 0', { lineNo: leg.lineNo });
    const k = stockKeyString(leg.key);
    const state = balances.get(k) ?? { key: leg.key, ...(current.get(k) ?? { onHand: ZERO, reserved: ZERO }) };
    const inbound = isInbound(leg.movementType);
    const signed = inbound ? leg.quantity : leg.quantity.neg();
    const after = state.onHand.add(signed);
    if (!inbound) {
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
    }
    movements.push({ ...leg, signedQuantity: signed, onHandBefore: state.onHand, onHandAfter: after });
    balances.set(k, { ...state, onHand: after });
  }

  if (shortages.length) {
    throw new DomainError('INSUFFICIENT_STOCK', 'Không đủ tồn kho khả dụng', { lines: shortages });
  }
  return { movements, balances };
}

/** Vượt ngưỡng xuống: trước ≥ ngưỡng, sau < ngưỡng. */
export function crossedBelow(before: Qty, after: Qty, threshold: Qty | null | undefined): boolean {
  if (!threshold) return false;
  return before.gte(threshold) && after.lt(threshold);
}

/** Hết hàng: trước > 0, sau ≤ 0. */
export function becameOutOfStock(before: Qty, after: Qty): boolean {
  return before.gt(0) && after.lte(0);
}
