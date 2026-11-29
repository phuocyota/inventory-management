import type { DocumentType, MovementType, SerialStatus, SerialUniquenessScope } from '@inventory-platform/contracts';
import { fmt, ZERO, type Qty } from './decimal.js';
import type { Allocation } from './allocation.js';
import { DomainError } from './errors.js';

/** Trạng thái tính vào on hand (I-08). */
export type { SerialStatus } from '@inventory-platform/contracts';

export const SERIAL_ON_HAND_STATUSES: ReadonlySet<SerialStatus> = new Set<SerialStatus>(['IN_STOCK', 'RESERVED']);
/** Trạng thái serial đang nằm trong một kho (warehouse_id NOT NULL). */
export const SERIAL_LOCATED_STATUSES: ReadonlySet<SerialStatus> = new Set<SerialStatus>(['IN_STOCK', 'RESERVED', 'QUARANTINE']);

export const serialKey = (itemId: string, serialNumber: string): string => itemId + '|' + serialNumber;

/**
 * Dòng của item SERIAL (BR-16): số lượng nguyên theo đơn vị cơ sở, số serial = số lượng, không trùng trong dòng.
 */
export function assertSerialLine(lineNo: number, quantity: Qty, serials: readonly string[] | null | undefined): void {
  if (!quantity.isInteger()) {
    throw new DomainError('FRACTIONAL_QUANTITY_NOT_ALLOWED', 'Item serial chỉ nhận số lượng nguyên', { lineNo, quantity: fmt(quantity) });
  }
  const count = serials?.length ?? 0;
  if (!quantity.eq(count)) {
    throw new DomainError('SERIAL_COUNT_MISMATCH', 'Số serial phải bằng số lượng theo đơn vị cơ sở', { lineNo, expected: fmt(quantity), actual: count });
  }
}

export interface SerialLineRef {
  lineNo: number;
  itemId: string;
  scope: SerialUniquenessScope;
  serials: readonly string[];
}

/** Trùng serial trong cùng request (cùng dòng hoặc khác dòng) → 400 DUPLICATE_SERIAL_IN_REQUEST. */
export function assertNoDuplicateSerials(lines: readonly SerialLineRef[]): void {
  const seen = new Map<string, { serialNumber: string; lineNos: number[] }>();
  for (const l of lines) {
    for (const sn of l.serials) {
      // phạm vi TENANT: cùng số serial là trùng dù khác item
      const k = l.scope === 'TENANT' ? 'T|' + sn : 'I|' + l.itemId + '|' + sn;
      const at = seen.get(k) ?? { serialNumber: sn, lineNos: [] };
      at.lineNos.push(l.lineNo);
      seen.set(k, at);
    }
  }
  const dups = [...seen.values()].filter((d) => d.lineNos.length > 1);
  if (dups.length) throw new DomainError('DUPLICATE_SERIAL_IN_REQUEST', 'Serial bị lặp trong request', { serials: dups.slice(0, 100) });
}

export interface SerialState {
  id: string;
  status: SerialStatus;
  warehouseId: string | null;
  /** P2-07: location hiện tại của serial (null = không location). */
  locationId?: string | null;
  lastMovementId?: string | null;
  /** BATCH_SERIAL: lô của serial (bất biến sau khi tạo). */
  batchId?: string | null;
}

/** Một chân ghi sổ của dòng serial. */
export interface SerialLegInput {
  legIndex: number;
  lineNo: number;
  itemId: string;
  movementType: MovementType;
  warehouseId: string;
  /** P2-07: location của chân (stock key). */
  locationId?: string | null;
  serials: readonly string[];
  /** Trạng thái sau điều chỉnh giảm (mặc định LOST). */
  adjustStatus?: SerialStatus | null;
  /** BATCH_SERIAL: lô của chân (undefined = item SERIAL, không kiểm lô). Serial mới gắn lô này; serial đã có phải cùng lô. */
  batchId?: string | null;
}

/** Chuyển trạng thái của một serial do một movement. */
export interface SerialMove {
  legIndex: number;
  lineNo: number;
  itemId: string;
  serialId: string;
  serialNumber: string;
  /** true: serial mới đăng ký bởi movement này. */
  created: boolean;
  fromStatus: SerialStatus | null;
  toStatus: SerialStatus;
  /** Kho của serial SAU movement (null khi rời kho). */
  warehouseId: string | null;
  /** Location của serial SAU movement (null khi rời kho hoặc không location). */
  locationId?: string | null;
  /** Lô của serial (BATCH_SERIAL), null với item SERIAL. */
  batchId?: string | null;
}

export interface SerialProblem {
  lineNo: number;
  serialNumber: string;
  status: SerialStatus | null;
  warehouseId: string | null;
  /** SERIAL_NOT_IN_LOCATION: location thực của serial và location dòng yêu cầu. */
  locationId?: string | null;
  expectedLocationId?: string | null;
  /** SERIAL_BATCH_MISMATCH: lô thực của serial và lô dòng yêu cầu. */
  batchId?: string | null;
  expectedBatchId?: string | null;
}

type ProblemCode = 'SERIAL_ALREADY_EXISTS' | 'SERIAL_NOT_IN_WAREHOUSE' | 'SERIAL_NOT_IN_LOCATION' | 'SERIAL_NOT_AVAILABLE' | 'SERIAL_ALREADY_RESERVED' | 'SERIAL_BATCH_MISMATCH';
const PROBLEM_MESSAGE: Record<ProblemCode, string> = {
  SERIAL_ALREADY_EXISTS: 'Serial đã tồn tại',
  SERIAL_NOT_IN_WAREHOUSE: 'Serial không nằm trong kho nguồn',
  SERIAL_NOT_IN_LOCATION: 'Serial không nằm ở location nguồn',
  SERIAL_NOT_AVAILABLE: 'Serial không ở trạng thái có thể xuất',
  SERIAL_ALREADY_RESERVED: 'Serial đang được giữ bởi reservation khác',
  SERIAL_BATCH_MISMATCH: 'Serial không thuộc lô của dòng',
};

/** Trạng thái đích của chân xuất. */
export function outboundSerialStatus(documentType: DocumentType, movementType: MovementType, adjustStatus?: SerialStatus | null): SerialStatus {
  switch (movementType) {
    case 'TRANSFER_OUT':
      return 'IN_TRANSIT';
    case 'ADJUST_OUT':
      return adjustStatus ?? 'LOST';
    case 'OUT':
      return documentType === 'DISPOSAL' ? 'DISPOSED' : 'ISSUED';
    default:
      throw new DomainError('VALIDATION_FAILED', 'Movement ' + movementType + ' không phải chân xuất serial');
  }
}

/**
 * I-03: chỉ xuất/giữ serial IN_STOCK tại đúng kho nguồn (và đúng location nguồn khi locationId !== undefined);
 * serial RESERVED (I-04) → SERIAL_ALREADY_RESERVED.
 */
export function outboundSerialProblem(
  state: SerialState | undefined,
  warehouseId: string,
  locationId?: string | null,
): 'SERIAL_NOT_IN_WAREHOUSE' | 'SERIAL_NOT_IN_LOCATION' | 'SERIAL_NOT_AVAILABLE' | 'SERIAL_ALREADY_RESERVED' | null {
  if (!state) return 'SERIAL_NOT_IN_WAREHOUSE';
  if (state.warehouseId !== warehouseId) return SERIAL_LOCATED_STATUSES.has(state.status) ? 'SERIAL_NOT_IN_WAREHOUSE' : 'SERIAL_NOT_AVAILABLE';
  if (locationId !== undefined && SERIAL_LOCATED_STATUSES.has(state.status) && (state.locationId ?? null) !== locationId) return 'SERIAL_NOT_IN_LOCATION';
  if (state.status === 'RESERVED') return 'SERIAL_ALREADY_RESERVED';
  return state.status === 'IN_STOCK' ? null : 'SERIAL_NOT_AVAILABLE';
}

/**
 * Chân nhập: serial chưa có → tạo; đã có thì chỉ nhận lại khi trạng thái cho phép:
 * REGISTERED (mọi loại nhập), ISSUED (CUSTOMER_RETURN), LOST/DAMAGED (điều chỉnh tăng — tìm lại), IN_TRANSIT (TRANSFER_IN cùng chứng từ).
 */
export function inboundSerialAction(documentType: DocumentType, movementType: MovementType, state: SerialState | undefined): 'CREATE' | 'UPDATE' | 'SERIAL_ALREADY_EXISTS' {
  if (movementType === 'TRANSFER_IN') return state?.status === 'IN_TRANSIT' ? 'UPDATE' : 'SERIAL_ALREADY_EXISTS';
  if (!state) return 'CREATE';
  if (state.status === 'REGISTERED') return 'UPDATE';
  if (documentType === 'CUSTOMER_RETURN' && state.status === 'ISSUED') return 'UPDATE';
  if ((documentType === 'ADJUSTMENT' || documentType === 'STOCKTAKE_ADJUSTMENT') && (state.status === 'LOST' || state.status === 'DAMAGED')) return 'UPDATE';
  return 'SERIAL_ALREADY_EXISTS';
}

function throwProblems(problems: { code: ProblemCode; p: SerialProblem }[], message?: string): void {
  if (!problems.length) return;
  const code = problems[0]!.code;
  const serials = problems.filter((x) => x.code === code).map((x) => x.p);
  throw new DomainError(code, message ?? PROBLEM_MESSAGE[code], { serials: serials.slice(0, 100) });
}

/**
 * Mô phỏng các chân theo thứ tự (chuyển kho: OUT rồi IN) trên trạng thái serial đã khóa.
 * Gom mọi serial vi phạm cùng mã lỗi để trả về một lần.
 */
export function planSerialMoves(documentType: DocumentType, legs: readonly SerialLegInput[], current: ReadonlyMap<string, SerialState>, newId: () => string): SerialMove[] {
  const state = new Map(current);
  const moves: SerialMove[] = [];
  const problems: { code: ProblemCode; p: SerialProblem }[] = [];
  for (const leg of legs) {
    const inbound = leg.movementType === 'IN' || leg.movementType === 'TRANSFER_IN' || leg.movementType === 'ADJUST_IN';
    for (const sn of leg.serials) {
      const k = serialKey(leg.itemId, sn);
      const s = state.get(k);
      const problem = (code: ProblemCode) =>
        problems.push({
          code,
          p: {
            lineNo: leg.lineNo,
            serialNumber: sn,
            status: s?.status ?? null,
            warehouseId: s?.warehouseId ?? null,
            ...(code === 'SERIAL_BATCH_MISMATCH' ? { batchId: s?.batchId ?? null, expectedBatchId: leg.batchId ?? null } : {}),
            ...(code === 'SERIAL_NOT_IN_LOCATION' ? { locationId: s?.locationId ?? null, expectedLocationId: leg.locationId ?? null } : {}),
          },
        });
      const legLocation = leg.locationId ?? null;
      // BATCH_SERIAL: serial đã có phải thuộc đúng lô của chân (serial.batch = line.batch).
      // Ngoại lệ: chân nhập serial REGISTERED (chưa từng/không còn nằm trong tồn, vd. đảo phiếu nhập sai lô) → gắn lại lô của chân.
      const rebatch = inbound && leg.batchId !== undefined && s?.status === 'REGISTERED';
      const batchMismatch = !rebatch && leg.batchId !== undefined && s !== undefined && (s.batchId ?? null) !== leg.batchId;
      if (inbound) {
        const action = inboundSerialAction(documentType, leg.movementType, s);
        if (action === 'SERIAL_ALREADY_EXISTS') {
          problem(action);
          continue;
        }
        if (batchMismatch) {
          problem('SERIAL_BATCH_MISMATCH');
          continue;
        }
        const id = s?.id ?? newId();
        const batchId = s && !rebatch ? (s.batchId ?? null) : (leg.batchId ?? null);
        moves.push({ legIndex: leg.legIndex, lineNo: leg.lineNo, itemId: leg.itemId, serialId: id, serialNumber: sn, created: action === 'CREATE', fromStatus: s?.status ?? null, toStatus: 'IN_STOCK', warehouseId: leg.warehouseId, locationId: legLocation, batchId });
        state.set(k, { id, status: 'IN_STOCK', warehouseId: leg.warehouseId, locationId: legLocation, batchId });
      } else {
        const code = outboundSerialProblem(s, leg.warehouseId, legLocation);
        if (code) {
          problem(code);
          continue;
        }
        if (batchMismatch) {
          problem('SERIAL_BATCH_MISMATCH');
          continue;
        }
        const to = outboundSerialStatus(documentType, leg.movementType, leg.adjustStatus);
        const located = SERIAL_LOCATED_STATUSES.has(to);
        const batchId = s!.batchId ?? null;
        const locationId = located ? legLocation : null;
        moves.push({ legIndex: leg.legIndex, lineNo: leg.lineNo, itemId: leg.itemId, serialId: s!.id, serialNumber: sn, created: false, fromStatus: s!.status, toStatus: to, warehouseId: located ? leg.warehouseId : null, locationId, batchId });
        state.set(k, { id: s!.id, status: to, warehouseId: located ? leg.warehouseId : null, locationId, batchId });
      }
    }
  }
  throwProblems(problems);
  return moves;
}

/** Kết quả suy phân bổ lô từ serial của dòng xuất BATCH_SERIAL. */
export interface SerialAllocation {
  /** Phân bổ theo lô (thứ tự lô xuất hiện đầu tiên trong danh sách serial). */
  allocations: Allocation[];
  /** serialNumber → batchId. */
  batchOf: Map<string, string>;
}

/**
 * P2-04 BATCH_SERIAL, chân xuất: lô do serial quyết định (mỗi serial thuộc đúng một lô) ⇒ phân bổ = đếm serial theo lô.
 * Kiểm serial trước (I-03, cùng mã lỗi với planSerialMoves) để báo lỗi serial trước lỗi lô/tồn.
 * Client gửi batchId/allocations thì phải khớp đúng phân bổ suy ra (cùng lô, cùng số lượng) → nếu không SERIAL_BATCH_MISMATCH.
 * `states` theo serialNumber (đọc dưới khóa item).
 */
export function deriveSerialAllocations(
  lineNo: number,
  warehouseId: string,
  serials: readonly string[],
  states: ReadonlyMap<string, SerialState>,
  requested?: readonly Allocation[] | null,
  /** P2-07: location nguồn của dòng (undefined = không kiểm location). */
  locationId?: string | null,
): SerialAllocation {
  const problems: { code: ProblemCode; p: SerialProblem }[] = [];
  const batchOf = new Map<string, string>();
  const totals = new Map<string, Qty>();
  for (const sn of serials) {
    const s = states.get(sn);
    const code = outboundSerialProblem(s, warehouseId, locationId);
    if (code) {
      problems.push({
        code,
        p: { lineNo, serialNumber: sn, status: s?.status ?? null, warehouseId: s?.warehouseId ?? null, ...(code === 'SERIAL_NOT_IN_LOCATION' ? { locationId: s?.locationId ?? null, expectedLocationId: locationId ?? null } : {}) },
      });
      continue;
    }
    if (!s!.batchId) {
      problems.push({ code: 'SERIAL_BATCH_MISMATCH', p: { lineNo, serialNumber: sn, status: s!.status, warehouseId: s!.warehouseId, batchId: null, expectedBatchId: null } });
      continue;
    }
    batchOf.set(sn, s!.batchId);
    totals.set(s!.batchId, (totals.get(s!.batchId) ?? ZERO).add(1));
  }
  throwProblems(problems);
  const allocations = [...totals].map(([batchId, quantity]) => ({ batchId, quantity }));
  if (requested?.length) {
    const want = new Map<string, Qty>();
    for (const a of requested) want.set(a.batchId, (want.get(a.batchId) ?? ZERO).add(a.quantity));
    const same = want.size === totals.size && [...want].every(([b, q]) => totals.get(b)?.eq(q) ?? false);
    if (!same) {
      throw new DomainError('SERIAL_BATCH_MISMATCH', 'Serial không khớp lô/phân bổ của dòng', {
        lineNo,
        requested: [...want].map(([batchId, q]) => ({ batchId, quantity: fmt(q) })),
        bySerials: allocations.map((a) => ({ batchId: a.batchId, quantity: fmt(a.quantity) })),
      });
    }
  }
  return { allocations, batchOf };
}

/** Một dòng stock_movement_serials của chứng từ gốc, gắn với chân đảo tương ứng. */
export interface OriginalSerialMove {
  reversalLegIndex: number;
  lineNo: number;
  itemId: string;
  serialId: string;
  serialNumber: string;
  movementId: string;
  /** seq của movement gốc (bigint dạng chuỗi). */
  seq: string;
  fromStatus: SerialStatus | null;
  toStatus: SerialStatus;
  /** Kho của movement gốc. */
  warehouseId: string;
  /** Location của movement gốc. */
  locationId?: string | null;
}

/**
 * Đảo serial của chứng từ: serial phải đang ở đúng trạng thái + kho mà chứng từ gốc để lại
 * (movement cuối của chứng từ gốc cho serial đó), nếu không → SERIAL_NOT_AVAILABLE.
 * Không đòi last movement trùng: chứng từ sau đã bị đảo thì serial đã về đúng trạng thái đó.
 * Serial do chứng từ gốc tạo ra quay về REGISTERED (không xóa).
 */
export function planSerialReversal(rows: readonly OriginalSerialMove[], current: ReadonlyMap<string, SerialState>): SerialMove[] {
  const bySeqDesc = [...rows].sort((a, b) => (BigInt(b.seq) > BigInt(a.seq) ? 1 : BigInt(b.seq) < BigInt(a.seq) ? -1 : 0));
  const latest = new Map<string, OriginalSerialMove>();
  for (const r of bySeqDesc) if (!latest.has(r.serialId)) latest.set(r.serialId, r);
  const problems: { code: ProblemCode; p: SerialProblem }[] = [];
  for (const [serialId, r] of latest) {
    const s = current.get(serialId);
    const located = SERIAL_LOCATED_STATUSES.has(r.toStatus);
    if (!s || s.status !== r.toStatus || (located && (s.warehouseId !== r.warehouseId || (s.locationId ?? null) !== (r.locationId ?? null)))) {
      problems.push({ code: 'SERIAL_NOT_AVAILABLE', p: { lineNo: r.lineNo, serialNumber: r.serialNumber, status: s?.status ?? null, warehouseId: s?.warehouseId ?? null } });
    }
  }
  throwProblems(problems, 'Serial đã thay đổi sau chứng từ gốc, không đảo được');
  return bySeqDesc
    .map((r) => {
      const to: SerialStatus = r.fromStatus ?? 'REGISTERED';
      return {
        legIndex: r.reversalLegIndex,
        lineNo: r.lineNo,
        itemId: r.itemId,
        serialId: r.serialId,
        serialNumber: r.serialNumber,
        created: false,
        fromStatus: r.toStatus,
        toStatus: to,
        warehouseId: SERIAL_LOCATED_STATUSES.has(to) ? r.warehouseId : null,
        locationId: SERIAL_LOCATED_STATUSES.has(to) ? (r.locationId ?? null) : null,
      };
    })
    .sort((a, b) => a.legIndex - b.legIndex);
}
