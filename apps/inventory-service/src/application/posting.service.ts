import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DOCUMENT_NUMBER_PREFIX, type DocumentType, type EventType } from '@inventory-platform/contracts';
import {
  assertLegLocations,
  assertNotFrozen,
  autoAllocate,
  becameOutOfStock,
  deriveSerialAllocations,
  buildLegs,
  crossedBelow,
  DomainError,
  fmt,
  localDate,
  outboundPolicy,
  pickRequired,
  planPosting,
  planReservation,
  planSerialMoves,
  planSerialReversal,
  qty,
  serialKey,
  stockKeyString,
  validateManualAllocations,
  ZERO,
  type Allocation,
  type BalanceState,
  type BatchCandidate,
  type BatchStatus,
  type LocationState,
  type OriginalSerialMove,
  type PostingLeg,
  type PostingPlan,
  type Qty,
  type SerialLegInput,
  type SerialMove,
  type SerialState,
  type SerialStatus,
  type StockKey,
  type StocktakeScope,
} from '@inventory-platform/core';
import type { InsufficientStockLine } from '@inventory-platform/contracts';
import type { Db } from '../db/database.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { writeOutbox } from '../infrastructure/outbox.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { FaultInjector } from '../shared/faults.js';
import { uuidv7 } from '../shared/ids.js';
import { nn } from '../shared/numbers.js';

export interface ResolvedLine {
  lineNo: number;
  itemId: string;
  externalProductId: string | null;
  /** Số lượng theo đơn vị cơ sở. */
  quantity: Qty;
  inputQuantity: string;
  inputUnitId: string;
  conversionFactor: Qty;
  unitCost: string | null;
  direction?: 'IN' | 'OUT';
  note: string | null;
  /** QUANTITY | BATCH | SERIAL | BATCH_SERIAL (mặc định QUANTITY). */
  trackingType?: string;
  allocationStrategy?: string;
  /** Lô của dòng nhập (đã tạo/khớp ở StockService). */
  batchId?: string | null;
  /** Phân bổ lô tường minh của dòng xuất (đơn vị cơ sở). Không có + item theo lô → tự phân bổ FIFO/FEFO dưới khóa item. */
  allocations?: Allocation[] | null;
  /** Item SERIAL: số serial của dòng (số lượng/trùng đã kiểm ở StockService). */
  serials?: string[] | null;
  /** Trạng thái serial sau điều chỉnh giảm. */
  serialStatus?: SerialStatus | null;
  /** Phạm vi unique serial của item (ITEM | TENANT). */
  serialScope?: string;
  /** P2-07: location nguồn (chân xuất) / đích (chân nhập) của dòng. */
  sourceLocationId?: string | null;
  targetLocationId?: string | null;
}

function chunks<T>(rows: T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/** Loại chứng từ mà chân của dòng là chân xuất (cần phân bổ lô). */
function isOutboundLine(documentType: DocumentType, l: ResolvedLine): boolean {
  switch (documentType) {
    case 'ISSUE':
    case 'DISPOSAL':
    case 'SUPPLIER_RETURN':
    case 'PRODUCTION_CONSUMPTION':
    case 'RESERVATION_ISSUE':
    case 'TRANSFER':
      return true;
    case 'ADJUSTMENT':
    case 'STOCKTAKE_ADJUSTMENT':
      return l.direction === 'OUT';
    default:
      return false;
  }
}

export interface PostingHeader {
  documentType: DocumentType;
  sourceWarehouseId?: string | null;
  targetWarehouseId?: string | null;
  supplierId?: string | null;
  reasonCode?: string | null;
  externalRef?: { type: string; id: string } | null;
  occurredAt?: string | null;
  note?: string | null;
  metadata?: Record<string, unknown> | null;
  reversalOfDocumentId?: string | null;
  /** RESERVATION_ISSUE: reservation được confirm. */
  reservationId?: string | null;
  /** STOCKTAKE_ADJUSTMENT: kiểm kê đang hoàn tất (được miễn freeze của chính nó). */
  stocktakeId?: string | null;
}

/** Một phân bổ giữ hàng (P2-05): chân xuất đã khóa + balance + serial được giữ. */
export interface ReservedLeg {
  leg: PostingLeg;
  balanceId: string;
  serials: { id: string; serialNumber: string }[];
}

export interface MovementDto {
  id: string;
  seq: string;
  lineNo: number;
  movementType: string;
  warehouseId: string;
  locationId: string | null;
  itemId: string;
  batchId: string | null;
  quantity: string;
  onHandBefore: string;
  onHandAfter: string;
  /** Item SERIAL: các serial của movement. */
  serials?: string[];
}

export interface PostingResponse {
  document: {
    id: string;
    documentNo: string;
    type: DocumentType;
    status: 'POSTED';
    sourceWarehouseId: string | null;
    targetWarehouseId: string | null;
    reasonCode: string | null;
    externalRef: { type: string; id: string } | null;
    reversalOfDocumentId: string | null;
    occurredAt: string;
    postedAt: string;
  };
  movements: MovementDto[];
}

const EVENT_BY_TYPE: Record<DocumentType, EventType> = {
  RECEIPT: 'inventory.stock.imported',
  OPENING: 'inventory.stock.imported',
  CUSTOMER_RETURN: 'inventory.stock.imported',
  PRODUCTION_OUTPUT: 'inventory.stock.imported',
  ISSUE: 'inventory.stock.exported',
  DISPOSAL: 'inventory.stock.exported',
  SUPPLIER_RETURN: 'inventory.stock.exported',
  PRODUCTION_CONSUMPTION: 'inventory.stock.exported',
  RESERVATION_ISSUE: 'inventory.stock.exported',
  TRANSFER: 'inventory.stock.transferred',
  ADJUSTMENT: 'inventory.stock.adjusted',
  STOCKTAKE_ADJUSTMENT: 'inventory.stock.adjusted',
  REVERSAL: 'inventory.document.reversed',
};

/** scope jsonb của stocktakes → bộ lọc chuẩn hóa (locationPaths đã gồm cây con, tính lúc tạo). */
export function stocktakeScopeOf(raw: unknown): StocktakeScope {
  const s = (raw ?? {}) as { locationPaths?: string[]; itemIds?: string[]; batchIds?: string[] };
  return { locationPaths: s.locationPaths, itemIds: s.itemIds, batchIds: s.batchIds };
}

/** Item advisory lock (bước 2 của thứ tự khóa chuẩn), sort theo item_id. Dùng chung cho job nền (không qua DI). */
export async function lockItemsInOrder(trx: Db, tenantId: string, itemIds: string[]): Promise<void> {
  for (const id of [...new Set(itemIds)].sort()) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId + ':' + id}, 0))`.execute(trx);
  }
}

/**
 * Đường ghi tồn duy nhất (port từ mbh StockMovementService.change). Chạy trong transaction của MutationService.
 * Thứ tự khóa cố định: idempotency → item advisory locks (sort) → balance rows (sort id) ⇒ không deadlock.
 */
@Injectable()
export class PostingService {
  constructor(@Inject(FaultInjector) private readonly faults: FaultInjector) {}

  async post(
    trx: Db,
    ctx: TenantContext,
    header: PostingHeader,
    lines: ResolvedLine[],
    presetLegs?: PostingLeg[],
    /** REVERSAL: chuyển trạng thái serial của chứng từ gốc (chân đảo tương ứng). */
    reversalSerials?: OriginalSerialMove[],
  ): Promise<MutationResult<PostingResponse>> {
    const t = ctx.tenantId;
    const warehouseIds = [...new Set([header.sourceWarehouseId, header.targetWarehouseId].filter((x): x is string => Boolean(x)))];
    const whs = await this.lockWarehouses(trx, t, warehouseIds);
    const inactive = whs.filter((w) => w.status !== 'ACTIVE').map((w) => w.id);
    if (inactive.length) throw new DomainError('WAREHOUSE_NOT_ACTIVE', 'Kho không ở trạng thái ACTIVE', { warehouseIds: inactive });

    // 1. khóa theo item (mọi kho), thứ tự item_id tăng dần — trước khi đọc tồn lô để phân bổ
    await this.lockItems(trx, t, presetLegs ? presetLegs.map((l) => l.key.itemId) : lines.map((l) => l.itemId));

    const now = new Date();
    // 1b. location (P2-07): khóa FOR SHARE + luật trước phân bổ lô (báo lỗi location trước lỗi lô/tồn)
    const preliminary = presetLegs ?? this.locationLegs(header, lines);
    await this.checkLocations(trx, t, header.documentType, preliminary, whs, pickRequired(header.documentType));
    const serialBatches = new Map<number, Map<string, string>>();
    const legs = presetLegs ?? (await this.legsWithAllocations(trx, ctx, header, lines, now, serialBatches));
    // 1c. kiểm kê BLOCK_MOVEMENTS (P2-08): kho đang giữ FOR SHARE ⇒ start kiểm kê (FOR UPDATE kho) không chen được
    await this.checkFreeze(trx, t, legs, header.stocktakeId ?? null);

    // 2. đảm bảo có dòng balance rồi khóa FOR UPDATE theo id
    const keys = new Map<string, StockKey>();
    for (const l of legs) keys.set(stockKeyString(l.key), l.key);
    const keyList = [...keys.values()];
    const current = await this.lockBalances(trx, t, keyList);

    // tổng tồn theo (kho, item) trước ghi sổ — cho sự kiện low/out-of-stock (gồm cả lô không bị chạm)
    const pairTotalsBefore = await this.pairTotals(trx, t, keyList);

    // 2b. serial: khóa FOR UPDATE theo id (sau balance) rồi kiểm I-02/I-03 — trước kiểm tồn để báo đúng lỗi serial
    const serialMoves = await this.serialMoves(trx, ctx, header, lines, legs, reversalSerials, serialBatches);

    // 3. luật nghiệp vụ thuần (không âm, không vượt available)
    const plan = planPosting(legs, current);
    return this.write(trx, ctx, header, lines, now, plan, current, serialMoves, pairTotalsBefore);
  }

  /**
   * Khóa item (advisory, xact) theo item_id tăng dần — khóa đầu tiên của mọi đường ghi tồn/serial/reservation.
   * Khóa lặp lại trong cùng transaction là reentrant.
   */
  lockItems(trx: Db, tenantId: string, itemIds: string[]): Promise<void> {
    return lockItemsInOrder(trx, tenantId, itemIds);
  }

  /**
   * Giữ hàng (P2-05) trên kho: cùng đường phân bổ với xuất (FEFO/FIFO/tường minh/serial) dưới khóa item,
   * khóa balance + serial theo thứ tự chuẩn, tăng reserved (I-06). Caller ghi reservation lines + đổi trạng thái serial.
   */
  async reserve(trx: Db, ctx: TenantContext, warehouseId: string, lines: ResolvedLine[]): Promise<ReservedLeg[]> {
    const t = ctx.tenantId;
    const whs = await this.lockWarehouses(trx, t, [warehouseId]);
    const wh = whs[0]!;
    if (wh.status !== 'ACTIVE') throw new DomainError('WAREHOUSE_NOT_ACTIVE', 'Kho không ở trạng thái ACTIVE', { warehouseIds: [wh.id] });
    await this.lockItems(trx, t, lines.map((l) => l.itemId));
    const header: PostingHeader = { documentType: 'RESERVATION_ISSUE', sourceWarehouseId: warehouseId };
    // giữ hàng = chuẩn bị lấy hàng ⇒ location phải is_pickable
    await this.checkLocations(trx, t, header.documentType, this.locationLegs(header, lines), whs, true);
    const serialBatches = new Map<number, Map<string, string>>();
    const legs = await this.legsWithAllocations(trx, ctx, header, lines, new Date(), serialBatches);
    const keys = new Map<string, StockKey>();
    for (const l of legs) keys.set(stockKeyString(l.key), l.key);
    const current = await this.lockBalances(trx, t, [...keys.values()]);
    // serial phải IN_STOCK tại kho (RESERVED → SERIAL_ALREADY_RESERVED); kiểm trước tồn để báo đúng lỗi serial
    const moves = await this.serialMoves(trx, ctx, header, lines, legs, undefined, serialBatches);
    const plan = planReservation(legs, current);
    const now = new Date();
    for (const [k, b] of plan.balances) {
      await trx
        .updateTable('stock_balances')
        .set({ reserved: fmt(b.reserved), updated_at: now, version: sql`version + 1` })
        .where('tenant_id', '=', t)
        .where('id', '=', current.get(k)!.id)
        .execute();
    }
    return legs.map((leg, i) => ({
      leg,
      balanceId: current.get(stockKeyString(leg.key))!.id,
      serials: moves.filter((m) => m.legIndex === i).map((m) => ({ id: m.serialId, serialNumber: m.serialNumber })),
    }));
  }

  /**
   * Kho của chứng từ, FOR SHARE (sort id) — chặn PATCH kho (đổi status/locationRequired, FOR UPDATE) chạy chen giữa
   * kiểm tra và ghi sổ. Khóa trước item lock; PATCH kho không giữ khóa nào khác nên không tạo vòng chờ.
   */
  private async lockWarehouses(trx: Db, t: string, warehouseIds: string[]): Promise<{ id: string; status: string; location_required: boolean }[]> {
    if (!warehouseIds.length) return [];
    return trx
      .selectFrom('warehouses')
      .select(['id', 'status', 'location_required'])
      .where('tenant_id', '=', t)
      .where('id', 'in', [...new Set(warehouseIds)].sort())
      .orderBy('id')
      .forShare()
      .execute();
  }

  /**
   * P2-08: chân ghi sổ vào phạm vi kiểm kê đang mở (COUNTING/SUBMITTED) với freeze BLOCK_MOVEMENTS → STOCKTAKE_IN_PROGRESS.
   * Gọi khi đã giữ kho FOR SHARE: start kiểm kê khóa kho FOR UPDATE nên trạng thái đọc được ổn định tới hết transaction.
   */
  private async checkFreeze(trx: Db, t: string, legs: PostingLeg[], ownStocktakeId: string | null): Promise<void> {
    const warehouseIds = [...new Set(legs.map((l) => l.key.warehouseId))];
    if (!warehouseIds.length) return;
    let q = trx
      .selectFrom('stocktakes')
      .select(['id', 'stocktake_no', 'warehouse_id', 'scope'])
      .where('tenant_id', '=', t)
      .where('warehouse_id', 'in', warehouseIds)
      .where('status', 'in', ['COUNTING', 'SUBMITTED'])
      .where('freeze_mode', '=', 'BLOCK_MOVEMENTS');
    if (ownStocktakeId) q = q.where('id', '<>', ownStocktakeId);
    const frozen = await q.orderBy('id').execute();
    if (!frozen.length) return;
    const locationIds = [...new Set(legs.map((l) => l.key.locationId).filter((x): x is string => Boolean(x)))];
    const paths = locationIds.length ? await trx.selectFrom('warehouse_locations').select(['id', 'path']).where('tenant_id', '=', t).where('id', 'in', locationIds).execute() : [];
    assertNotFrozen(
      legs,
      new Map(paths.map((p) => [p.id, p.path])),
      frozen.map((s) => ({ id: s.id, stocktakeNo: s.stocktake_no, warehouseId: s.warehouse_id, scope: stocktakeScopeOf(s.scope) })),
    );
  }

  /** Các chân (chưa phân bổ lô) chỉ để kiểm location: mỗi dòng đúng kho + location của nó. */
  private locationLegs(header: PostingHeader, lines: ResolvedLine[]): PostingLeg[] {
    return buildLegs({
      documentType: header.documentType,
      sourceWarehouseId: header.sourceWarehouseId,
      targetWarehouseId: header.targetWarehouseId,
      lines: lines.map((l) => ({
        lineNo: l.lineNo,
        itemId: l.itemId,
        quantity: l.quantity,
        direction: l.direction,
        sourceLocationId: l.sourceLocationId ?? null,
        targetLocationId: l.targetLocationId ?? null,
      })),
    });
  }

  /**
   * P2-07: khóa location của các chân FOR SHARE (sort id; sau item lock, trước balance) rồi áp luật location.
   * Tạo location con / đổi trạng thái location giữ FOR UPDATE trên location đó ⇒ không chen được giữa kiểm tra và ghi sổ.
   */
  private async checkLocations(
    trx: Db,
    t: string,
    documentType: DocumentType,
    legs: PostingLeg[],
    warehouses: { id: string; location_required: boolean }[],
    requirePickable: boolean,
  ): Promise<void> {
    const ids = [...new Set(legs.map((l) => l.key.locationId).filter((x): x is string => Boolean(x)))].sort();
    const locations = new Map<string, LocationState>();
    if (ids.length) {
      const rows = await trx
        .selectFrom('warehouse_locations')
        .select(['id', 'warehouse_id', 'code', 'status', 'is_pickable'])
        .where('tenant_id', '=', t)
        .where('id', 'in', ids)
        .orderBy('id')
        .forShare()
        .execute();
      const parents = await trx
        .selectFrom('warehouse_locations')
        .select('parent_location_id')
        .distinct()
        .where('tenant_id', '=', t)
        .where('parent_location_id', 'in', ids)
        .where('status', '<>', 'ARCHIVED')
        .execute();
      const hasChildren = new Set(parents.map((p) => p.parent_location_id));
      for (const r of rows) {
        locations.set(r.id, { id: r.id, warehouseId: r.warehouse_id, code: r.code, status: r.status as LocationState['status'], isPickable: r.is_pickable, hasChildren: hasChildren.has(r.id) });
      }
    }
    assertLegLocations({ documentType, legs, locations, locationRequired: new Map(warehouses.map((w) => [w.id, w.location_required])), requirePickable });
  }

  /** Đảm bảo có dòng balance cho mọi key rồi khóa FOR UPDATE theo id. */
  private async lockBalances(trx: Db, t: string, keyList: StockKey[]): Promise<Map<string, BalanceState & { id: string }>> {
    await trx
      .insertInto('stock_balances')
      .values(keyList.map((k) => ({ id: uuidv7(), tenant_id: t, warehouse_id: k.warehouseId, location_id: k.locationId, item_id: k.itemId, batch_id: k.batchId })))
      .onConflict((oc) => oc.constraint('uq_stock_key').doNothing())
      .execute();
    const balanceRows = await trx
      .selectFrom('stock_balances')
      .select(['id', 'warehouse_id', 'location_id', 'item_id', 'batch_id', 'on_hand', 'reserved'])
      .where('tenant_id', '=', t)
      .where((eb) =>
        eb.or(
          keyList.map((k) =>
            eb.and([
              eb('warehouse_id', '=', k.warehouseId),
              eb('item_id', '=', k.itemId),
              k.locationId ? eb('location_id', '=', k.locationId) : eb('location_id', 'is', null),
              k.batchId ? eb('batch_id', '=', k.batchId) : eb('batch_id', 'is', null),
            ]),
          ),
        ),
      )
      .orderBy('id')
      .forUpdate()
      .execute();
    const current = new Map<string, BalanceState & { id: string }>();
    for (const r of balanceRows) {
      current.set(stockKeyString({ warehouseId: r.warehouse_id, locationId: r.location_id, itemId: r.item_id, batchId: r.batch_id }), {
        id: r.id,
        onHand: qty(r.on_hand),
        reserved: qty(r.reserved),
      });
    }
    return current;
  }

  /** Ghi chứng từ + ledger + projection + outbox sau khi đã có kế hoạch (mọi khóa đã giữ). */
  private async write(
    trx: Db,
    ctx: TenantContext,
    header: PostingHeader,
    lines: ResolvedLine[],
    now: Date,
    plan: PostingPlan,
    /** balance id theo stock key (đã khóa ở lockBalances). */
    current: Map<string, { id: string }>,
    serialMoves: SerialMove[],
    pairTotalsBefore: Map<string, Qty>,
  ): Promise<MutationResult<PostingResponse>> {
    const t = ctx.tenantId;
    // 4. số chứng từ liên tục theo tenant × loại × năm
    const period = String(now.getUTCFullYear());
    const prefix = DOCUMENT_NUMBER_PREFIX[header.documentType];
    const seqRow = await trx
      .insertInto('document_sequences')
      .values({ tenant_id: t, prefix, period, next_value: 2 })
      .onConflict((oc) => oc.columns(['tenant_id', 'prefix', 'period']).doUpdateSet({ next_value: sql`document_sequences.next_value + 1` }))
      .returning('next_value')
      .executeTakeFirstOrThrow();
    const documentNo = prefix + '-' + period + '-' + String(Number(seqRow.next_value) - 1).padStart(6, '0');
    const occurredAt = header.occurredAt ? new Date(header.occurredAt) : now;
    const documentId = uuidv7();
    const createdBy = actorOf(ctx);

    await trx
      .insertInto('inventory_documents')
      .values({
        id: documentId,
        tenant_id: t,
        document_no: documentNo,
        document_type: header.documentType,
        status: 'POSTED',
        application_id: ctx.applicationId,
        source_warehouse_id: header.sourceWarehouseId ?? null,
        target_warehouse_id: header.targetWarehouseId ?? null,
        supplier_id: header.supplierId ?? null,
        reason_code: header.reasonCode ?? null,
        external_ref_type: header.externalRef?.type ?? null,
        external_ref_id: header.externalRef?.id ?? null,
        reversal_of_document_id: header.reversalOfDocumentId ?? null,
        reservation_id: header.reservationId ?? null,
        stocktake_id: header.stocktakeId ?? null,
        occurred_at: occurredAt,
        posted_at: now,
        note: header.note ?? null,
        metadata: JSON.stringify(header.metadata ?? {}),
        created_by: createdBy,
      })
      .execute();

    const batchesByLine = new Map<number, Set<string | null>>();
    for (const m of plan.movements) {
      const s = batchesByLine.get(m.lineNo) ?? new Set<string | null>();
      s.add(m.key.batchId);
      batchesByLine.set(m.lineNo, s);
    }
    const lineBatch = (lineNo: number): string | null => {
      const s = batchesByLine.get(lineNo);
      return s && s.size === 1 ? [...s][0]! : null;
    };
    const lineIds = new Map<number, string>();
    await trx
      .insertInto('inventory_document_lines')
      .values(
        lines.map((l) => {
          const id = uuidv7();
          lineIds.set(l.lineNo, id);
          return {
            id,
            tenant_id: t,
            document_id: documentId,
            line_no: l.lineNo,
            item_id: l.itemId,
            external_product_id: l.externalProductId,
            batch_id: lineBatch(l.lineNo),
            source_location_id: l.sourceLocationId ?? null,
            target_location_id: l.targetLocationId ?? null,
            quantity: fmt(l.quantity),
            input_quantity: l.inputQuantity,
            input_unit_id: l.inputUnitId,
            conversion_factor: fmt(l.conversionFactor),
            unit_cost: l.unitCost,
            direction: l.direction === 'IN' ? 1 : l.direction === 'OUT' ? -1 : null,
            note: l.note,
          };
        }),
      )
      .execute();

    // 5. ledger append-only
    this.faults.hit('ledger.append');
    const movementRows = plan.movements.map((m) => ({
      id: uuidv7(),
      tenant_id: t,
      document_id: documentId,
      document_line_id: lineIds.get(m.lineNo)!,
      movement_type: m.movementType,
      warehouse_id: m.key.warehouseId,
      location_id: m.key.locationId,
      item_id: m.key.itemId,
      batch_id: m.key.batchId,
      quantity: fmt(m.signedQuantity),
      on_hand_before: fmt(m.onHandBefore),
      on_hand_after: fmt(m.onHandAfter),
      unit_cost: m.unitCost ?? null,
      reversal_of_movement_id: m.reversalOfMovementId ?? null,
      application_id: ctx.applicationId,
      correlation_id: ctx.requestId,
      occurred_at: occurredAt,
      created_by: createdBy,
    }));
    const inserted = await trx.insertInto('stock_movements').values(movementRows).returning(['id', 'seq']).execute();
    const seqById = new Map(inserted.map((r) => [r.id, r.seq]));
    this.faults.hit('posting.after_movements');
    if (serialMoves.length) await this.applySerials(trx, ctx, lines, serialMoves, movementRows.map((m) => m.id), lineIds);
    const serialsByLeg = new Map<number, string[]>();
    for (const m of serialMoves) {
      const list = serialsByLeg.get(m.legIndex) ?? [];
      list.push(m.serialNumber);
      serialsByLeg.set(m.legIndex, list);
    }

    // 6. projection số dư (cùng transaction)
    const lastSeq = new Map<string, string>();
    movementRows.forEach((m, i) => lastSeq.set(stockKeyString(plan.movements[i]!.key), seqById.get(m.id)!));
    for (const [k, b] of plan.balances) {
      await trx
        .updateTable('stock_balances')
        .set({ on_hand: fmt(b.onHand), last_movement_seq: lastSeq.get(k) ?? null, updated_at: now, version: sql`version + 1` })
        .where('tenant_id', '=', t)
        .where('id', '=', current.get(k)!.id)
        .execute();
    }

    const movements: MovementDto[] = movementRows.map((m, i) => ({
      id: m.id,
      seq: seqById.get(m.id)!,
      lineNo: plan.movements[i]!.lineNo,
      movementType: m.movement_type,
      warehouseId: m.warehouse_id,
      locationId: m.location_id,
      itemId: m.item_id,
      batchId: m.batch_id,
      quantity: m.quantity,
      onHandBefore: m.on_hand_before,
      onHandAfter: m.on_hand_after,
      ...(serialsByLeg.has(i) ? { serials: serialsByLeg.get(i)! } : {}),
    }));
    const externalRef = header.externalRef ?? null;
    const document: PostingResponse['document'] = {
      id: documentId,
      documentNo,
      type: header.documentType,
      status: 'POSTED',
      sourceWarehouseId: header.sourceWarehouseId ?? null,
      targetWarehouseId: header.targetWarehouseId ?? null,
      reasonCode: header.reasonCode ?? null,
      externalRef,
      reversalOfDocumentId: header.reversalOfDocumentId ?? null,
      occurredAt: occurredAt.toISOString(),
      postedAt: now.toISOString(),
    };

    // 7. outbox events
    const extByLine = new Map(lines.map((l) => [l.lineNo, l.externalProductId]));
    await writeOutbox(trx, {
      tenantId: t,
      type: EVENT_BY_TYPE[header.documentType],
      aggregateType: 'document',
      aggregateId: documentId,
      correlationId: ctx.requestId,
      data: {
        documentId,
        documentNo,
        documentType: header.documentType,
        sourceWarehouseId: document.sourceWarehouseId,
        targetWarehouseId: document.targetWarehouseId,
        reversalOfDocumentId: document.reversalOfDocumentId,
        externalRef,
        lines: movements.map((m) => ({
          lineNo: m.lineNo,
          itemId: m.itemId,
          externalProductId: extByLine.get(m.lineNo) ?? null,
          warehouseId: m.warehouseId,
          locationId: m.locationId,
          batchId: m.batchId,
          movementType: m.movementType,
          quantity: m.quantity,
          onHandAfter: m.onHandAfter,
          ...(m.serials ? { serials: m.serials } : {}),
        })),
      },
    });
    await this.thresholdEvents(trx, ctx, plan, pairTotalsBefore);

    return { status: 201, body: { document, movements }, resourceType: 'inventory_document', resourceId: documentId };
  }

  /**
   * Chuyển trạng thái serial của chứng từ (P2-03). Gọi sau khi đã giữ item lock + balance lock:
   * khóa serial của các item trong chứng từ FOR UPDATE ORDER BY id (thứ tự khóa chuẩn), mô phỏng từng chân.
   */
  private async serialMoves(
    trx: Db,
    ctx: TenantContext,
    header: PostingHeader,
    lines: ResolvedLine[],
    legs: PostingLeg[],
    reversal?: OriginalSerialMove[],
    /** BATCH_SERIAL chân xuất: serialNumber → lô (suy ra ở legsWithAllocations). */
    serialBatches: Map<number, Map<string, string>> = new Map(),
  ): Promise<SerialMove[]> {
    const t = ctx.tenantId;
    if (reversal?.length) {
      const ids = [...new Set(reversal.map((r) => r.serialId))];
      const rows = await trx
        .selectFrom('inventory_serials')
        .select(['id', 'status', 'warehouse_id', 'location_id', 'last_movement_id'])
        .where('tenant_id', '=', t)
        .where(sql<boolean>`id = ANY(${ids}::uuid[])`)
        .orderBy('id')
        .forUpdate()
        .execute();
      return planSerialReversal(
        reversal,
        new Map(rows.map((r) => [r.id, { id: r.id, status: r.status as SerialStatus, warehouseId: r.warehouse_id, locationId: r.location_id, lastMovementId: r.last_movement_id }])),
      );
    }
    const byLine = new Map(lines.filter((l) => l.serials?.length).map((l) => [l.lineNo, l]));
    if (!byLine.size) return [];
    const serialLegs: SerialLegInput[] = [];
    legs.forEach((leg, i) => {
      const l = byLine.get(leg.lineNo);
      if (!l) return;
      const base = { legIndex: i, lineNo: l.lineNo, itemId: l.itemId, movementType: leg.movementType, warehouseId: leg.key.warehouseId, locationId: leg.key.locationId, adjustStatus: l.serialStatus ?? null };
      if (l.trackingType !== 'BATCH_SERIAL') {
        serialLegs.push({ ...base, serials: l.serials! });
        return;
      }
      // mỗi chân (lô) chỉ mang serial của lô đó; dòng nhập: một lô cho mọi serial
      const batchOf = serialBatches.get(l.lineNo);
      const serials = batchOf ? l.serials!.filter((sn) => batchOf.get(sn) === leg.key.batchId) : l.serials!;
      serialLegs.push({ ...base, serials, batchId: leg.key.batchId });
    });
    const itemIds = [...new Set([...byLine.values()].map((l) => l.itemId))];
    const numbers = [...new Set([...byLine.values()].flatMap((l) => l.serials!))];
    const rows = await trx
      .selectFrom('inventory_serials')
      .select(['id', 'item_id', 'serial_number', 'status', 'warehouse_id', 'location_id', 'batch_id'])
      .where('tenant_id', '=', t)
      .where('item_id', 'in', itemIds)
      .where(sql<boolean>`serial_number = ANY(${numbers}::text[])`)
      .orderBy('id')
      .forUpdate()
      .execute();
    const current = new Map(
      rows.map((r) => [serialKey(r.item_id, r.serial_number), { id: r.id, status: r.status as SerialStatus, warehouseId: r.warehouse_id, locationId: r.location_id, batchId: r.batch_id }]),
    );
    const moves = planSerialMoves(header.documentType, serialLegs, current, uuidv7);

    // I-02 phạm vi TENANT: số serial mới không được trùng serial của item khác (đọc, không khóa: item khác không thuộc khóa của ta;
    // trùng song song giữa hai item phạm vi TENANT do unique index chặn)
    const created = moves.filter((m) => m.created);
    if (created.length) {
      const scopeOf = new Map(lines.map((l) => [l.itemId, l.serialScope ?? 'ITEM']));
      const others = await trx
        .selectFrom('inventory_serials')
        .select(['item_id', 'serial_number', 'uniqueness_scope'])
        .where('tenant_id', '=', t)
        .where(sql<boolean>`serial_number = ANY(${[...new Set(created.map((m) => m.serialNumber))]}::text[])`)
        .execute();
      const conflicts = created.flatMap((m) =>
        others
          .filter((o) => o.serial_number === m.serialNumber && o.item_id !== m.itemId && (o.uniqueness_scope === 'TENANT' || scopeOf.get(m.itemId) === 'TENANT'))
          .map((o) => ({ lineNo: m.lineNo, serialNumber: m.serialNumber, status: null, warehouseId: null, conflictItemId: o.item_id })),
      );
      if (conflicts.length) throw new DomainError('SERIAL_ALREADY_EXISTS', 'Serial đã tồn tại (phạm vi TENANT)', { serials: conflicts.slice(0, 100) });
    }
    return moves;
  }

  /** Ghi projection serial + lịch sử (stock_movement_serials) + serial theo dòng. Chèn theo lô 1000 dòng (giới hạn tham số pg). */
  private async applySerials(trx: Db, ctx: TenantContext, lines: ResolvedLine[], moves: SerialMove[], movementIds: string[], lineIds: Map<number, string>): Promise<void> {
    const t = ctx.tenantId;
    const final = new Map<string, { move: SerialMove; movementId: string }>();
    for (const m of moves) final.set(m.serialId, { move: m, movementId: movementIds[m.legIndex]! });
    const scopeOf = new Map(lines.map((l) => [l.itemId, l.serialScope ?? 'ITEM']));
    const createdIds = new Set(moves.filter((m) => m.created).map((m) => m.serialId));

    const inserts = [...createdIds].map((id) => {
      const f = final.get(id)!;
      return {
        id,
        tenant_id: t,
        item_id: f.move.itemId,
        serial_number: f.move.serialNumber,
        uniqueness_scope: scopeOf.get(f.move.itemId) ?? 'ITEM',
        batch_id: f.move.batchId ?? null,
        status: f.move.toStatus,
        warehouse_id: f.move.warehouseId,
        location_id: f.move.locationId ?? null,
        last_movement_id: f.movementId,
      };
    });
    for (const chunk of chunks(inserts)) await trx.insertInto('inventory_serials').values(chunk).execute();

    const updates = [...final].filter(([id]) => !createdIds.has(id));
    for (const chunk of chunks(updates)) {
      const ids = chunk.map(([id]) => id);
      const statuses = chunk.map(([, f]) => f.move.toStatus);
      const warehouses = chunk.map(([, f]) => f.move.warehouseId);
      const locations = chunk.map(([, f]) => f.move.locationId ?? null);
      const movements = chunk.map(([, f]) => f.movementId);
      const batches = chunk.map(([, f]) => f.move.batchId ?? null);
      await sql`
        UPDATE inventory_serials s
        SET status = v.status, warehouse_id = v.warehouse_id, location_id = v.location_id, last_movement_id = v.movement_id, batch_id = coalesce(v.batch_id, s.batch_id), version = s.version + 1
        FROM unnest(${ids}::uuid[], ${statuses}::text[], ${warehouses}::uuid[], ${locations}::uuid[], ${movements}::uuid[], ${batches}::uuid[]) AS v(id, status, warehouse_id, location_id, movement_id, batch_id)
        WHERE s.tenant_id = ${t}::uuid AND s.id = v.id`.execute(trx);
    }

    const history = moves.map((m) => ({ tenant_id: t, movement_id: movementIds[m.legIndex]!, serial_id: m.serialId, from_status: m.fromStatus, to_status: m.toStatus }));
    for (const chunk of chunks(history)) await trx.insertInto('stock_movement_serials').values(chunk).execute();

    const perLine = new Map<string, { tenant_id: string; document_line_id: string; serial_id: string }>();
    for (const m of moves) {
      const lineId = lineIds.get(m.lineNo)!;
      perLine.set(lineId + '|' + m.serialId, { tenant_id: t, document_line_id: lineId, serial_id: m.serialId });
    }
    for (const chunk of chunks([...perLine.values()])) await trx.insertInto('inventory_document_line_serials').values(chunk).execute();
  }

  /** Σ on_hand theo (kho, item) cho các cặp bị chạm, đọc dưới khóa item (không ai ghi song song). */
  private async pairTotals(trx: Db, tenantId: string, keys: StockKey[]): Promise<Map<string, Qty>> {
    const pairs = [...new Map(keys.map((k) => [k.warehouseId + '|' + k.itemId, k])).values()];
    const out = new Map<string, Qty>(pairs.map((k) => [k.warehouseId + '|' + k.itemId, ZERO]));
    if (!pairs.length) return out;
    const rows = await trx
      .selectFrom('stock_balances')
      .select(['warehouse_id', 'item_id', sql<string>`sum(on_hand)`.as('on_hand')])
      .where('tenant_id', '=', tenantId)
      .where((eb) => eb.or(pairs.map((k) => eb.and([eb('warehouse_id', '=', k.warehouseId), eb('item_id', '=', k.itemId)]))))
      .groupBy(['warehouse_id', 'item_id'])
      .execute();
    for (const r of rows) out.set(r.warehouse_id + '|' + r.item_id, qty(r.on_hand));
    return out;
  }

  /**
   * Gắn phân bổ lô cho dòng xuất của item theo lô (P2-02), chạy SAU khóa item:
   * - phân bổ tường minh → BR-07 (tổng, trùng lô, trạng thái, hạn dùng);
   * - không có → FIFO/FEFO trên tồn khả dụng còn lại (đã trừ phân bổ tường minh và dòng trước).
   */
  private async legsWithAllocations(
    trx: Db,
    ctx: TenantContext,
    header: PostingHeader,
    lines: ResolvedLine[],
    now: Date,
    serialBatches: Map<number, Map<string, string>>,
  ): Promise<PostingLeg[]> {
    const t = ctx.tenantId;
    const batchLines = lines.filter((l) => (l.trackingType === 'BATCH' || l.trackingType === 'BATCH_SERIAL') && isOutboundLine(header.documentType, l));
    const prepared = new Map<number, Allocation[]>();
    if (batchLines.length) {
      const tenant = await trx.selectFrom('tenants').select('timezone').where('id', '=', t).executeTakeFirstOrThrow();
      const today = localDate(now, tenant.timezone);
      const warehouseId = (header.documentType === 'ADJUSTMENT' || header.documentType === 'STOCKTAKE_ADJUSTMENT' ? header.targetWarehouseId ?? header.sourceWarehouseId : header.sourceWarehouseId)!;
      const itemIds = [...new Set(batchLines.map((l) => l.itemId))];
      const rows = await trx
        .selectFrom('inventory_batches as bt')
        .select(['bt.id', 'bt.item_id', 'bt.batch_number', 'bt.expires_on', 'bt.status', 'bt.first_received_at', 'bt.created_at'])
        .where('bt.tenant_id', '=', t)
        .where('bt.item_id', 'in', itemIds)
        .execute();
      // tồn theo (location, lô) tại kho nguồn — mỗi dòng chỉ lấy ở location của nó (P2-07)
      const balances = await trx
        .selectFrom('stock_balances')
        .select(['location_id', 'batch_id', 'on_hand', 'reserved'])
        .where('tenant_id', '=', t)
        .where('warehouse_id', '=', warehouseId)
        .where('item_id', 'in', itemIds)
        .where('batch_id', 'is not', null)
        .execute();
      const slot = (locationId: string | null | undefined, batchId: string) => (locationId ?? '-') + '|' + batchId;
      const batchInfo = new Map(rows.map((r) => [r.id, { itemId: r.item_id, batchNumber: r.batch_number, expiresOn: r.expires_on, status: r.status as BatchStatus }]));
      const remaining = new Map(balances.map((r) => [slot(r.location_id, r.batch_id!), qty(r.on_hand).sub(qty(r.reserved))]));

      // BATCH_SERIAL: lô do serial quyết định → phân bổ tường minh suy ra từ serial (đọc dưới khóa item: mọi đổi trạng thái serial đều giữ khóa này)
      const bsLines = batchLines.filter((l) => l.trackingType === 'BATCH_SERIAL');
      if (bsLines.length) {
        const sRows = await trx
          .selectFrom('inventory_serials')
          .select(['id', 'item_id', 'serial_number', 'status', 'warehouse_id', 'location_id', 'batch_id'])
          .where('tenant_id', '=', t)
          .where('item_id', 'in', [...new Set(bsLines.map((l) => l.itemId))])
          .where(sql<boolean>`serial_number = ANY(${[...new Set(bsLines.flatMap((l) => l.serials ?? []))]}::text[])`)
          .execute();
        for (const l of bsLines) {
          const states = new Map<string, SerialState>(
            sRows
              .filter((r) => r.item_id === l.itemId)
              .map((r) => [r.serial_number, { id: r.id, status: r.status as SerialStatus, warehouseId: r.warehouse_id, locationId: r.location_id, batchId: r.batch_id }]),
          );
          const derived = deriveSerialAllocations(l.lineNo, warehouseId, l.serials ?? [], states, l.allocations, l.sourceLocationId ?? null);
          serialBatches.set(l.lineNo, derived.batchOf);
          l.allocations = derived.allocations;
        }
      }

      // phân bổ tường minh trước, để tự phân bổ không "giành" lô client đã chọn
      for (const l of batchLines) {
        if (!l.allocations?.length) continue;
        const own = new Map([...batchInfo].filter(([, b]) => b.itemId === l.itemId));
        validateManualAllocations(l.lineNo, l.quantity, l.allocations, own, outboundPolicy(header.documentType, today, true));
        for (const a of l.allocations) remaining.set(slot(l.sourceLocationId, a.batchId), (remaining.get(slot(l.sourceLocationId, a.batchId)) ?? ZERO).sub(a.quantity));
        prepared.set(l.lineNo, l.allocations);
      }
      const shortages: InsufficientStockLine[] = [];
      for (const l of batchLines) {
        if (l.allocations?.length) continue;
        const strategy = l.allocationStrategy === 'FIFO' ? 'FIFO' : l.allocationStrategy === 'FEFO' ? 'FEFO' : null;
        if (!strategy) throw new DomainError('BATCH_REQUIRED', 'Item phân bổ MANUAL: dòng cần batchId hoặc allocations', { lineNo: l.lineNo, itemId: l.itemId });
        const candidates: BatchCandidate[] = rows
          .filter((r) => r.item_id === l.itemId)
          .map((r) => ({
            batchId: r.id,
            available: remaining.get(slot(l.sourceLocationId, r.id)) ?? ZERO,
            expiresOn: r.expires_on,
            receivedAt: (r.first_received_at ?? r.created_at).toISOString(),
            status: r.status as BatchStatus,
          }));
        const res = autoAllocate(strategy, l.quantity, candidates, outboundPolicy(header.documentType, today, false));
        if (!res.complete) {
          shortages.push({
            lineNo: l.lineNo,
            itemId: l.itemId,
            warehouseId,
            locationId: l.sourceLocationId ?? null,
            batchId: null,
            requested: fmt(l.quantity),
            available: fmt(res.eligibleAvailable.gt(0) ? res.eligibleAvailable : ZERO),
          });
          continue;
        }
        for (const a of res.allocations) remaining.set(slot(l.sourceLocationId, a.batchId), (remaining.get(slot(l.sourceLocationId, a.batchId)) ?? ZERO).sub(a.quantity));
        prepared.set(l.lineNo, res.allocations);
      }
      if (shortages.length) throw new DomainError('INSUFFICIENT_STOCK', 'Không đủ tồn kho khả dụng (lô hợp lệ)', { lines: shortages });
    }
    return buildLegs({
      documentType: header.documentType,
      sourceWarehouseId: header.sourceWarehouseId,
      targetWarehouseId: header.targetWarehouseId,
      lines: lines.map((l) => ({
        lineNo: l.lineNo,
        itemId: l.itemId,
        quantity: l.quantity,
        unitCost: l.unitCost,
        direction: l.direction,
        batchId: l.batchId ?? null,
        allocations: prepared.get(l.lineNo) ?? null,
        sourceLocationId: l.sourceLocationId ?? null,
        targetLocationId: l.targetLocationId ?? null,
      })),
    });
  }

  /** low/out-of-stock theo tổng (kho, item) — với item theo lô là Σ mọi lô, không phải từng lô. */
  private async thresholdEvents(trx: Db, ctx: TenantContext, plan: PostingPlan, before: Map<string, Qty>): Promise<void> {
    const after = new Map(before);
    const keyOf = new Map<string, StockKey>();
    for (const m of plan.movements) {
      const k = m.key.warehouseId + '|' + m.key.itemId;
      keyOf.set(k, m.key);
      after.set(k, (after.get(k) ?? ZERO).add(m.signedQuantity));
    }
    const itemIds = [...new Set([...keyOf.values()].map((k) => k.itemId))];
    if (!itemIds.length) return;
    const items = await trx.selectFrom('inventory_items').select(['id', 'low_stock_threshold']).where('tenant_id', '=', ctx.tenantId).where('id', 'in', itemIds).execute();
    const settings = await trx
      .selectFrom('item_warehouse_settings')
      .select(['item_id', 'warehouse_id', 'low_stock_threshold'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('item_id', 'in', itemIds)
      .execute();
    const itemThreshold = new Map(items.map((i) => [i.id, i.low_stock_threshold]));
    const whThreshold = new Map(settings.map((s) => [s.item_id + '|' + s.warehouse_id, s.low_stock_threshold]));
    for (const [k, key] of keyOf) {
      const prev = before.get(k) ?? ZERO;
      const next = after.get(k)!;
      const raw = whThreshold.has(key.itemId + '|' + key.warehouseId) ? whThreshold.get(key.itemId + '|' + key.warehouseId) : itemThreshold.get(key.itemId);
      const threshold = raw === null || raw === undefined ? null : qty(raw);
      const base = { warehouseId: key.warehouseId, itemId: key.itemId, onHandBefore: fmt(prev), onHand: fmt(next) };
      if (becameOutOfStock(prev, next)) {
        await writeOutbox(trx, { tenantId: ctx.tenantId, type: 'inventory.stock.out_of_stock', aggregateType: 'stock', aggregateId: key.itemId, correlationId: ctx.requestId, data: base });
      } else if (crossedBelow(prev, next, threshold)) {
        await writeOutbox(trx, {
          tenantId: ctx.tenantId,
          type: 'inventory.stock.low',
          aggregateType: 'stock',
          aggregateId: key.itemId,
          correlationId: ctx.requestId,
          data: { ...base, threshold: nn(raw ?? null) },
        });
      }
    }
  }
}
