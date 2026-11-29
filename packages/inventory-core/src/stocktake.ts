import type { StocktakeStatus } from '@inventory-platform/contracts';
import { type Qty } from './decimal.js';
import { DomainError } from './errors.js';
import { SERIAL_ON_HAND_STATUSES, type SerialState, type SerialStatus } from './serial.js';
import type { StockKey } from './stock-key.js';

export type { StocktakeStatus } from '@inventory-platform/contracts';

/**
 * Phạm vi kiểm kê (P2-08) đã chuẩn hóa: các bộ lọc AND với nhau, bộ lọc rỗng/không có = không lọc.
 * locationPaths: materialized path của location trong scope — gồm cả cây con (mã + cha location bất biến ⇒ path bất biến).
 */
export interface StocktakeScope {
  locationPaths?: readonly string[];
  itemIds?: readonly string[];
  batchIds?: readonly string[];
}

/** Location path thuộc scope: trùng hoặc là con cháu của một path trong scope. Scope có location ⇒ hàng không location nằm ngoài. */
export function pathInScope(path: string | null, paths: readonly string[] | undefined): boolean {
  if (!paths?.length) return true;
  if (!path) return false;
  return paths.some((p) => path === p || path.startsWith(p + '/'));
}

export function keyInScope(key: { locationPath: string | null; itemId: string; batchId: string | null }, scope: StocktakeScope): boolean {
  if (!pathInScope(key.locationPath, scope.locationPaths)) return false;
  if (scope.itemIds?.length && !scope.itemIds.includes(key.itemId)) return false;
  if (scope.batchIds?.length && (!key.batchId || !scope.batchIds.includes(key.batchId))) return false;
  return true;
}

const intersects = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined, eq: (x: T, y: T) => boolean): boolean =>
  !a?.length || !b?.length || a.some((x) => b.some((y) => eq(x, y)));

/**
 * Hai phạm vi (cùng kho) có thể chung stock key không — bảo thủ: chỉ coi là tách rời khi một chiều lọc chắc chắn rời nhau
 * (item, lô, hoặc cây location không lồng nhau). Hai kiểm kê mở chồng phạm vi sẽ cộng chênh lệch hai lần ⇒ cấm.
 */
export function scopesOverlap(a: StocktakeScope, b: StocktakeScope): boolean {
  return (
    intersects(a.itemIds, b.itemIds, (x, y) => x === y) &&
    intersects(a.batchIds, b.batchIds, (x, y) => x === y) &&
    intersects(a.locationPaths, b.locationPaths, (p, q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/'))
  );
}

export type StocktakeAction = 'START' | 'COUNT' | 'SUBMIT' | 'COMPLETE' | 'CANCEL';
const ALLOWED_FROM: Record<StocktakeAction, readonly StocktakeStatus[]> = {
  START: ['DRAFT'],
  COUNT: ['COUNTING'],
  SUBMIT: ['COUNTING'],
  COMPLETE: ['SUBMITTED'],
  CANCEL: ['DRAFT', 'COUNTING', 'SUBMITTED'],
};

/** DRAFT → COUNTING → SUBMITTED → COMPLETED; DRAFT/COUNTING/SUBMITTED → CANCELLED. Còn lại: STOCKTAKE_INVALID_STATE. */
export function assertStocktakeTransition(status: StocktakeStatus, action: StocktakeAction): void {
  if (!ALLOWED_FROM[action].includes(status)) {
    throw new DomainError('STOCKTAKE_INVALID_STATE', 'Kiểm kê đang ở trạng thái ' + status + ', không thể ' + action, { status, action, allowedFrom: ALLOWED_FROM[action] });
  }
}

/** Kiểm kê đang mở với freeze BLOCK_MOVEMENTS trên kho của chứng từ. */
export interface FrozenStocktake {
  id: string;
  stocktakeNo: string;
  warehouseId: string;
  scope: StocktakeScope;
}

/**
 * BLOCK_MOVEMENTS: mọi chân ghi sổ (kể cả đảo chứng từ, xuất reservation) vào phạm vi kiểm kê đang mở bị từ chối.
 * pathOf: locationId → path (chân không location: null).
 */
export function assertNotFrozen(
  legs: readonly { lineNo: number; key: StockKey }[],
  pathOf: ReadonlyMap<string, string>,
  frozen: readonly FrozenStocktake[],
): void {
  for (const st of frozen) {
    const hits = legs.filter(
      (l) => l.key.warehouseId === st.warehouseId && keyInScope({ locationPath: l.key.locationId ? (pathOf.get(l.key.locationId) ?? null) : null, itemId: l.key.itemId, batchId: l.key.batchId }, st.scope),
    );
    if (hits.length) {
      throw new DomainError('STOCKTAKE_IN_PROGRESS', 'Phạm vi đang kiểm kê (' + st.stocktakeNo + ') chặn biến động tồn', {
        stocktakeId: st.id,
        stocktakeNo: st.stocktakeNo,
        lines: [...new Set(hits.map((h) => h.lineNo))],
      });
    }
  }
}

/** Dòng số lượng: chênh lệch = counted − system (theo snapshot); áp lên tồn hiện tại. 0 → không điều chỉnh. */
export function quantityAdjustment(system: Qty, counted: Qty): { direction: 'IN' | 'OUT'; quantity: Qty } | null {
  const diff = counted.sub(system);
  if (diff.isZero()) return null;
  return diff.gt(0) ? { direction: 'IN', quantity: diff } : { direction: 'OUT', quantity: diff.neg() };
}

export interface SerialCount {
  serialNumber: string;
  /** Có trong snapshot của dòng. */
  expected: boolean;
  /** Đếm thấy. */
  counted: boolean;
  /** Trạng thái hiện tại (đọc dưới khóa item); undefined = serial chưa có trong hệ thống. */
  state?: SerialState;
}

export interface SerialConflict {
  lineNo: number;
  serialNumber: string;
  status: SerialStatus | null;
  warehouseId: string | null;
  locationId: string | null;
  batchId: string | null;
  reason: 'LOCATED_ELSEWHERE' | 'NOT_RECEIVABLE' | 'BATCH_MISMATCH';
}

export interface SerialCountPlan {
  /** MISSING còn nằm tại key → ADJUST_OUT (LOST). */
  outbound: string[];
  /** UNEXPECTED chưa có / REGISTERED / LOST / DAMAGED → ADJUST_IN tại key. */
  inbound: string[];
  conflicts: SerialConflict[];
}

const RECEIVABLE: ReadonlySet<SerialStatus> = new Set<SerialStatus>(['REGISTERED', 'LOST', 'DAMAGED']);

/**
 * Serial của một dòng kiểm kê (key = kho, location, item, lô) khi hoàn tất — theo trạng thái HIỆN TẠI, không theo snapshot:
 * - MISSING (có trong snapshot, không đếm thấy): còn nằm tại key → xuất LOST; đã rời key sau snapshot → bỏ qua.
 * - UNEXPECTED (đếm thấy, không có trong snapshot): đã nằm tại key (về sau snapshot) → bỏ qua; chưa có / REGISTERED /
 *   LOST / DAMAGED → nhập; đang ở nơi khác hoặc trạng thái khác (ISSUED, IN_TRANSIT…) → xung đột, xử lý thủ công
 *   (vd chuyển kho) rồi hoàn tất lại.
 * - FOUND: không làm gì.
 * BATCH_SERIAL: serial đã có (trừ REGISTERED) phải cùng lô của dòng.
 */
export function planSerialCountAdjustment(
  lineNo: number,
  key: Pick<StockKey, 'warehouseId' | 'locationId' | 'batchId'>,
  serials: readonly SerialCount[],
): SerialCountPlan {
  const plan: SerialCountPlan = { outbound: [], inbound: [], conflicts: [] };
  const here = (s: SerialState | undefined) =>
    s !== undefined && SERIAL_ON_HAND_STATUSES.has(s.status) && s.warehouseId === key.warehouseId && (s.locationId ?? null) === (key.locationId ?? null);
  for (const c of serials) {
    const s = c.state;
    const sameBatch = (s?.batchId ?? null) === (key.batchId ?? null);
    if (c.expected && !c.counted) {
      if (here(s) && sameBatch) plan.outbound.push(c.serialNumber);
      continue;
    }
    if (!c.counted || c.expected) continue;
    const conflict = (reason: SerialConflict['reason']) =>
      plan.conflicts.push({ lineNo, serialNumber: c.serialNumber, status: s?.status ?? null, warehouseId: s?.warehouseId ?? null, locationId: s?.locationId ?? null, batchId: s?.batchId ?? null, reason });
    if (!s) {
      plan.inbound.push(c.serialNumber);
    } else if (here(s)) {
      if (!sameBatch) conflict('BATCH_MISMATCH');
    } else if (!RECEIVABLE.has(s.status)) {
      conflict(SERIAL_ON_HAND_STATUSES.has(s.status) || s.status === 'QUARANTINE' ? 'LOCATED_ELSEWHERE' : 'NOT_RECEIVABLE');
    } else if (s.status !== 'REGISTERED' && !sameBatch) {
      conflict('BATCH_MISMATCH');
    } else {
      plan.inbound.push(c.serialNumber);
    }
  }
  return plan;
}
