import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { ConfirmReservationInput, CreateReservationInput, ReleaseReservationInput, ReservationStatus } from '@inventory-platform/contracts';
import { assertReservationTransition, DomainError, fmt, qty, releaseReserved, resolveReservationTtl, ZERO, type Qty } from '@inventory-platform/core';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { StockReservationLinesTable, StockReservationsTable } from '../db/types.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { writeOutbox } from '../infrastructure/outbox.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage, uuidv7 } from '../shared/ids.js';
import { n } from '../shared/numbers.js';
import { CONFIG, DB } from '../shared/tokens.js';
import { PostingService, type PostingResponse, type ResolvedLine } from './posting.service.js';
import { StockService } from './stock.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

type ReservationRow = Selectable<StockReservationsTable>;
export type ReservationLineRow = Selectable<StockReservationLinesTable>;
type LineRow = ReservationLineRow;

const BATCH_TRACKED = new Set(['BATCH', 'BATCH_SERIAL']);
const SERIAL_TRACKED = new Set(['SERIAL', 'BATCH_SERIAL']);
const EMPTY_PAGE = { nextCursor: null, hasMore: false };

function chunks<T>(rows: T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export interface ReservationLineDto {
  lineNo: number;
  itemId: string;
  externalProductId: string | null;
  warehouseId: string;
  locationId: string | null;
  batchId: string | null;
  quantity: string;
  serials?: string[];
}

export interface ReservationDto {
  id: string;
  status: ReservationStatus;
  warehouseId: string;
  expiresAt: string;
  externalRef: { type: string; id: string } | null;
  confirmedDocumentId: string | null;
  releasedReason: string | null;
  closedAt: string | null;
  note: string | null;
  metadata: unknown;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  lines: ReservationLineDto[];
}

export interface ConfirmResponse extends PostingResponse {
  reservation: ReservationDto;
}

/**
 * Bỏ giữ toàn bộ (confirm/release/expire): giảm reserved đúng các balance đã giữ, serial RESERVED → IN_STOCK,
 * vô hiệu link serial. Gọi sau khóa item; khóa balance rồi serial theo id (thứ tự chuẩn).
 */
export async function releaseReservationHolds(trx: Db, t: string, reservationId: string, lines: LineRow[]): Promise<{ lineId: string; serialId: string; serialNumber: string }[]> {
  const per = new Map<string, Qty>();
  for (const l of lines) per.set(l.balance_id, (per.get(l.balance_id) ?? ZERO).add(qty(l.quantity)));
  const balances = await trx
    .selectFrom('stock_balances')
    .select(['id', 'reserved'])
    .where('tenant_id', '=', t)
    .where('id', 'in', [...per.keys()])
    .orderBy('id')
    .forUpdate()
    .execute();
  const now = new Date();
  for (const b of balances) {
    await trx
      .updateTable('stock_balances')
      .set({ reserved: fmt(releaseReserved(qty(b.reserved), per.get(b.id)!)), updated_at: now, version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', b.id)
      .execute();
  }
  const lineIds = lines.map((l) => l.id);
  const links = await trx
    .selectFrom('stock_reservation_serials as rs')
    .innerJoin('inventory_serials as s', (j) => j.onRef('s.tenant_id', '=', 'rs.tenant_id').onRef('s.id', '=', 'rs.serial_id'))
    .select(['rs.reservation_line_id', 'rs.serial_id', 's.serial_number'])
    .where('rs.tenant_id', '=', t)
    .where(sql<boolean>`rs.reservation_line_id = ANY(${lineIds}::uuid[])`)
    .where('rs.active', '=', true)
    .orderBy('s.serial_number')
    .execute();
  if (links.length) {
    const ids = links.map((l) => l.serial_id);
    await sql`SELECT id FROM inventory_serials WHERE tenant_id = ${t}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`.execute(trx);
    const r = await sql`
      UPDATE inventory_serials SET status = 'IN_STOCK', current_reservation_id = NULL, version = version + 1
      WHERE tenant_id = ${t}::uuid AND id = ANY(${ids}::uuid[]) AND status = 'RESERVED' AND current_reservation_id = ${reservationId}::uuid`.execute(trx);
    if (Number(r.numAffectedRows ?? 0) !== ids.length) throw new DomainError('INTERNAL_ERROR', 'Serial của reservation không còn ở trạng thái RESERVED');
    await sql`UPDATE stock_reservation_serials SET active = false WHERE tenant_id = ${t}::uuid AND reservation_line_id = ANY(${lineIds}::uuid[]) AND active`.execute(trx);
  }
  return links.map((l) => ({ lineId: l.reservation_line_id, serialId: l.serial_id, serialNumber: l.serial_number }));
}

export async function writeReservationEvent(
  trx: Db,
  tenantId: string,
  type: 'inventory.reservation.created' | 'inventory.reservation.confirmed' | 'inventory.reservation.released' | 'inventory.reservation.expired',
  dto: ReservationDto,
  correlationId: string | null,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await writeOutbox(trx, {
    tenantId,
    type,
    aggregateType: 'reservation',
    aggregateId: dto.id,
    correlationId,
    data: {
      reservationId: dto.id,
      status: dto.status,
      warehouseId: dto.warehouseId,
      expiresAt: dto.expiresAt,
      externalRef: dto.externalRef,
      lines: dto.lines,
      ...extra,
    },
  });
}

/**
 * P2-05 giữ hàng (DOMAIN_DESIGN §6): ACTIVE → CONFIRMED (chứng từ RESERVATION_ISSUE) | RELEASED | EXPIRED (job P2-06).
 * Reservation thuộc application tạo ra nó (app khác → 404). Mọi đổi trạng thái giữ khóa item trước (thứ tự khóa chuẩn:
 * item → balance → serial → reservation), nên đọc reservation/serial sau khóa item là ổn định.
 */
@Injectable()
export class ReservationService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly access: WarehouseAccessService,
    private readonly stock: StockService,
    private readonly posting: PostingService,
  ) {}

  async create(trx: Db, ctx: TenantContext, input: CreateReservationInput): Promise<MutationResult<ReservationDto>> {
    const t = ctx.tenantId;
    const warehouseId = input.warehouseId.toLowerCase();
    await this.access.assert(trx, ctx, [warehouseId], 'RESERVE');
    const tenant = await trx.selectFrom('tenants').select('settings').where('id', '=', t).executeTakeFirstOrThrow();
    const settings = (tenant.settings ?? {}) as Record<string, unknown>;
    const ttl = resolveReservationTtl(input.ttlSeconds, settings.reservationDefaultTtlSeconds, this.config.RESERVATION_MAX_TTL_SECONDS);
    const lines = await this.stock.resolveLines(trx, ctx, input.lines, 'OUT');

    const id = uuidv7();
    const now = new Date();
    await trx
      .insertInto('stock_reservations')
      .values({
        id,
        tenant_id: t,
        application_id: ctx.applicationId,
        warehouse_id: warehouseId,
        status: 'ACTIVE',
        expires_at: new Date(now.getTime() + ttl * 1000),
        external_ref_type: input.externalRef?.type ?? null,
        external_ref_id: input.externalRef?.id ?? null,
        note: input.note ?? null,
        metadata: JSON.stringify(input.metadata ?? {}),
        created_by: actorOf(ctx),
        created_at: now,
        updated_at: now,
      })
      .execute();

    const held = await this.posting.reserve(trx, ctx, warehouseId, lines);
    const byLine = new Map(lines.map((l) => [l.lineNo, l]));
    const allocationNo = new Map<number, number>();
    const lineRows = held.map((h) => {
      const l = byLine.get(h.leg.lineNo)!;
      allocationNo.set(l.lineNo, (allocationNo.get(l.lineNo) ?? 0) + 1);
      return {
        id: uuidv7(),
        tenant_id: t,
        reservation_id: id,
        line_no: l.lineNo,
        allocation_no: allocationNo.get(l.lineNo)!,
        item_id: l.itemId,
        external_product_id: l.externalProductId,
        warehouse_id: h.leg.key.warehouseId,
        location_id: h.leg.key.locationId,
        batch_id: h.leg.key.batchId,
        balance_id: h.balanceId,
        quantity: fmt(h.leg.quantity),
        input_quantity: l.inputQuantity,
        input_unit_id: l.inputUnitId,
        conversion_factor: fmt(l.conversionFactor),
      };
    });
    for (const c of chunks(lineRows)) await trx.insertInto('stock_reservation_lines').values(c).execute();

    const links = held.flatMap((h, i) => h.serials.map((s) => ({ tenant_id: t, reservation_line_id: lineRows[i]!.id, serial_id: s.id })));
    if (links.length) {
      for (const c of chunks(links)) await trx.insertInto('stock_reservation_serials').values(c).execute();
      const ids = links.map((l) => l.serial_id);
      const r = await sql`
        UPDATE inventory_serials SET status = 'RESERVED', current_reservation_id = ${id}::uuid, version = version + 1
        WHERE tenant_id = ${t}::uuid AND id = ANY(${ids}::uuid[]) AND status = 'IN_STOCK'`.execute(trx);
      if (Number(r.numAffectedRows ?? 0) !== ids.length) throw new DomainError('INTERNAL_ERROR', 'Trạng thái serial đổi trong lúc giữ hàng');
    }

    const dto = await this.load(trx, t, id);
    await this.event(trx, ctx, 'inventory.reservation.created', dto);
    return { status: 201, body: dto, resourceType: 'stock_reservation', resourceId: id };
  }

  async confirm(trx: Db, ctx: TenantContext, reservationId: string, input: ConfirmReservationInput): Promise<MutationResult<ConfirmResponse>> {
    const t = ctx.tenantId;
    const { reservation, lines } = await this.lockOwned(trx, ctx, reservationId);
    assertReservationTransition(reservation.status as ReservationStatus, 'CONFIRM', reservation.expires_at, new Date());
    const serials = await this.releaseHolds(trx, t, reservation.id, lines);

    // chứng từ xuất đúng các stock key + serial đã giữ (phân bổ tường minh, chính sách lô của RESERVATION_ISSUE)
    const items = await trx
      .selectFrom('inventory_items')
      .select(['id', 'tracking_type', 'allocation_strategy', 'serial_uniqueness_scope'])
      .where('tenant_id', '=', t)
      .where('id', 'in', [...new Set(lines.map((l) => l.item_id))])
      .execute();
    const itemById = new Map(items.map((i) => [i.id, i]));
    const serialsByLine = new Map<string, string[]>();
    for (const s of serials) serialsByLine.set(s.lineId, [...(serialsByLine.get(s.lineId) ?? []), s.serialNumber]);
    const grouped = new Map<number, LineRow[]>();
    for (const l of lines) grouped.set(l.line_no, [...(grouped.get(l.line_no) ?? []), l]);
    const resolved: ResolvedLine[] = [...grouped].map(([lineNo, rows]) => {
      const first = rows[0]!;
      const item = itemById.get(first.item_id)!;
      let quantity: Qty = ZERO;
      for (const r of rows) quantity = quantity.add(qty(r.quantity));
      const lineSerials = rows.flatMap((r) => serialsByLine.get(r.id) ?? []);
      return {
        lineNo,
        itemId: first.item_id,
        externalProductId: first.external_product_id,
        quantity,
        inputQuantity: first.input_quantity,
        inputUnitId: first.input_unit_id,
        conversionFactor: qty(first.conversion_factor),
        unitCost: null,
        note: null,
        trackingType: item.tracking_type,
        allocationStrategy: item.allocation_strategy,
        batchId: null,
        allocations: BATCH_TRACKED.has(item.tracking_type) ? rows.map((r) => ({ batchId: r.batch_id!, quantity: qty(r.quantity) })) : null,
        serials: SERIAL_TRACKED.has(item.tracking_type) ? lineSerials : null,
        serialStatus: null,
        serialScope: item.serial_uniqueness_scope,
        // một dòng giữ hàng = một location nguồn
        sourceLocationId: first.location_id,
        targetLocationId: null,
      };
    });
    const externalRef = reservation.external_ref_type && reservation.external_ref_id ? { type: reservation.external_ref_type, id: reservation.external_ref_id } : null;
    const posted = await this.posting.post(
      trx,
      ctx,
      {
        documentType: 'RESERVATION_ISSUE',
        sourceWarehouseId: reservation.warehouse_id,
        externalRef,
        occurredAt: input.occurredAt ?? null,
        note: input.note ?? reservation.note,
        reservationId: reservation.id,
        metadata: { reservationId: reservation.id },
      },
      resolved,
    );
    await trx
      .updateTable('stock_reservations')
      .set({ status: 'CONFIRMED', confirmed_document_id: posted.body.document.id, closed_at: new Date(), version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', reservation.id)
      .execute();
    const dto = await this.load(trx, t, reservation.id);
    await this.event(trx, ctx, 'inventory.reservation.confirmed', dto, { documentId: posted.body.document.id, documentNo: posted.body.document.documentNo });
    return { status: 200, body: { reservation: dto, ...posted.body }, resourceType: 'stock_reservation', resourceId: reservation.id };
  }

  async release(trx: Db, ctx: TenantContext, reservationId: string, input: ReleaseReservationInput): Promise<MutationResult<ReservationDto>> {
    const t = ctx.tenantId;
    const { reservation, lines } = await this.lockOwned(trx, ctx, reservationId);
    assertReservationTransition(reservation.status as ReservationStatus, 'RELEASE', reservation.expires_at, new Date());
    await this.releaseHolds(trx, t, reservation.id, lines);
    await trx
      .updateTable('stock_reservations')
      .set({ status: 'RELEASED', released_reason: input.reason, closed_at: new Date(), version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', reservation.id)
      .execute();
    const dto = await this.load(trx, t, reservation.id);
    await this.event(trx, ctx, 'inventory.reservation.released', dto, { reason: input.reason });
    return { status: 200, body: dto, resourceType: 'stock_reservation', resourceId: reservation.id };
  }

  async get(ctx: TenantContext, reservationId: string): Promise<ReservationDto> {
    const id = requireUuid(reservationId, 'reservation');
    const r = await this.db
      .selectFrom('stock_reservations')
      .select(['id', 'warehouse_id'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!r) throw new DomainError('NOT_FOUND', 'Không tìm thấy reservation');
    await this.access.assert(this.db, ctx, [r.warehouse_id], 'READ');
    return this.load(this.db, ctx.tenantId, id);
  }

  async list(ctx: TenantContext, q: { limit: number; cursor?: string; status?: string; warehouseId?: string; externalRefType?: string; externalRefId?: string }) {
    const ids = q.warehouseId ? [q.warehouseId.toLowerCase()] : await this.access.accessibleIds(this.db, ctx, 'READ');
    if (q.warehouseId) await this.access.assert(this.db, ctx, ids as string[], 'READ');
    if (ids !== 'ALL' && !ids.length) return { data: [], page: EMPTY_PAGE };
    let query = this.db
      .selectFrom('stock_reservations')
      .select('id')
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId);
    if (ids !== 'ALL') query = query.where('warehouse_id', 'in', ids);
    if (q.status) query = query.where('status', '=', q.status);
    if (q.externalRefType) query = query.where('external_ref_type', '=', q.externalRefType);
    if (q.externalRefId) query = query.where('external_ref_id', '=', q.externalRefId);
    const cursor = decodeCursor(q.cursor);
    if (cursor) query = query.where('id', '<', cursor);
    const rows = await query.orderBy('id', 'desc').limit(q.limit + 1).execute();
    const page = toPage(rows, q.limit, (r) => r.id, (r) => r.id);
    const data = await this.loadMany(this.db, ctx.tenantId, page.data);
    return { data, page: page.page };
  }

  /** Xem releaseReservationHolds (dùng chung với job hết hạn P2-06). */
  releaseHolds(trx: Db, t: string, reservationId: string, lines: LineRow[]) {
    return releaseReservationHolds(trx, t, reservationId, lines);
  }

  /** Reservation của app gọi (khác app → 404) + quyền RESERVE trên kho; khóa item rồi khóa hàng reservation. */
  private async lockOwned(trx: Db, ctx: TenantContext, reservationId: string): Promise<{ reservation: ReservationRow; lines: LineRow[] }> {
    const id = requireUuid(reservationId, 'reservation');
    const t = ctx.tenantId;
    const head = await trx
      .selectFrom('stock_reservations')
      .select(['id', 'warehouse_id'])
      .where('tenant_id', '=', t)
      .where('application_id', '=', ctx.applicationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!head) throw new DomainError('NOT_FOUND', 'Không tìm thấy reservation');
    await this.access.assert(trx, ctx, [head.warehouse_id], 'RESERVE');
    const lines = await trx.selectFrom('stock_reservation_lines').selectAll().where('tenant_id', '=', t).where('reservation_id', '=', id).orderBy('line_no').orderBy('allocation_no').execute();
    await this.posting.lockItems(trx, t, lines.map((l) => l.item_id));
    const reservation = await trx.selectFrom('stock_reservations').selectAll().where('tenant_id', '=', t).where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    return { reservation, lines };
  }

  private event(trx: Db, ctx: TenantContext, type: 'inventory.reservation.created' | 'inventory.reservation.confirmed' | 'inventory.reservation.released', dto: ReservationDto, extra: Record<string, unknown> = {}) {
    return writeReservationEvent(trx, ctx.tenantId, type, dto, ctx.requestId, extra);
  }

  async load(db: Db, t: string, id: string): Promise<ReservationDto> {
    const [dto] = await this.loadMany(db, t, [id]);
    if (!dto) throw new DomainError('NOT_FOUND', 'Không tìm thấy reservation');
    return dto;
  }

  private loadMany(db: Db, t: string, ids: string[]) {
    return loadReservations(db, t, ids);
  }
}

export async function loadReservations(db: Db, t: string, ids: string[]): Promise<ReservationDto[]> {
  if (!ids.length) return [];
  const heads = await db.selectFrom('stock_reservations').selectAll().where('tenant_id', '=', t).where('id', 'in', ids).execute();
  const lines = await db.selectFrom('stock_reservation_lines').selectAll().where('tenant_id', '=', t).where('reservation_id', 'in', ids).orderBy('line_no').orderBy('allocation_no').execute();
  const serialRows = lines.length
    ? await db
        .selectFrom('stock_reservation_serials as rs')
        .innerJoin('inventory_serials as s', (j) => j.onRef('s.tenant_id', '=', 'rs.tenant_id').onRef('s.id', '=', 'rs.serial_id'))
        .select(['rs.reservation_line_id', 's.serial_number'])
        .where('rs.tenant_id', '=', t)
        .where(sql<boolean>`rs.reservation_line_id = ANY(${lines.map((l) => l.id)}::uuid[])`)
        .orderBy('s.serial_number')
        .execute()
    : [];
  const serials = new Map<string, string[]>();
  for (const s of serialRows) serials.set(s.reservation_line_id, [...(serials.get(s.reservation_line_id) ?? []), s.serial_number]);
  const byRes = new Map<string, LineRow[]>();
  for (const l of lines) byRes.set(l.reservation_id, [...(byRes.get(l.reservation_id) ?? []), l]);
  const byId = new Map(heads.map((r) => [r.id, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is ReservationRow => Boolean(r))
    .map((r) => ({
      id: r.id,
      status: r.status as ReservationStatus,
      warehouseId: r.warehouse_id,
      expiresAt: r.expires_at.toISOString(),
      externalRef: r.external_ref_type && r.external_ref_id ? { type: r.external_ref_type, id: r.external_ref_id } : null,
      confirmedDocumentId: r.confirmed_document_id,
      releasedReason: r.released_reason,
      closedAt: r.closed_at ? r.closed_at.toISOString() : null,
      note: r.note,
      metadata: r.metadata,
      version: r.version,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      createdBy: r.created_by,
      lines: (byRes.get(r.id) ?? []).map((l) => ({
        lineNo: l.line_no,
        itemId: l.item_id,
        externalProductId: l.external_product_id,
        warehouseId: l.warehouse_id,
        locationId: l.location_id,
        batchId: l.batch_id,
        quantity: n(l.quantity),
        ...(serials.has(l.id) ? { serials: serials.get(l.id)! } : {}),
      })),
    }));
}
