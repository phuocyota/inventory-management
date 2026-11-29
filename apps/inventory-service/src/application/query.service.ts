import { Inject, Injectable } from '@nestjs/common';
import { sql, type RawBuilder } from 'kysely';
import { DomainError, fmt, localDate, qty, ZERO } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage, type Page } from '../shared/ids.js';
import { n, nn } from '../shared/numbers.js';
import { DB } from '../shared/tokens.js';
import { StockService } from './stock.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

const EMPTY_PAGE = { nextCursor: null, hasMore: false };

interface BalanceRow {
  id: string;
  warehouse_id: string;
  warehouse_code: string;
  item_id: string;
  sku: string;
  location_id: string | null;
  location_code: string | null;
  location_path: string | null;
  batch_id: string | null;
  batch_number: string | null;
  expires_on: string | null;
  batch_status: string | null;
  on_hand: string;
  reserved: string;
  updated_at: Date;
}

interface MovementRow {
  id: string;
  seq: string;
  document_id: string;
  document_no: string;
  document_type: string;
  movement_type: string;
  warehouse_id: string;
  item_id: string;
  sku: string;
  batch_id: string | null;
  location_id: string | null;
  quantity: string;
  on_hand_before: string;
  on_hand_after: string;
  unit_cost: string | null;
  reversal_of_movement_id: string | null;
  application_id: string;
  correlation_id: string | null;
  occurred_at: Date;
  created_at: Date;
  created_by: string | null;
}

function movementDto(m: MovementRow) {
  return {
    id: m.id,
    seq: m.seq,
    documentId: m.document_id,
    documentNo: m.document_no,
    documentType: m.document_type,
    movementType: m.movement_type,
    warehouseId: m.warehouse_id,
    itemId: m.item_id,
    sku: m.sku,
    batchId: m.batch_id,
    locationId: m.location_id,
    quantity: n(m.quantity),
    onHandBefore: n(m.on_hand_before),
    onHandAfter: n(m.on_hand_after),
    unitCost: nn(m.unit_cost),
    reversalOfMovementId: m.reversal_of_movement_id,
    applicationId: m.application_id,
    correlationId: m.correlation_id,
    occurredAt: m.occurred_at.toISOString(),
    createdAt: m.created_at.toISOString(),
    createdBy: m.created_by,
  };
}

const MOVEMENT_SELECT = sql`m.id, m.seq, m.document_id, d.document_no, d.document_type, m.movement_type, m.warehouse_id, m.item_id, i.sku,
  m.batch_id, m.location_id, m.quantity, m.on_hand_before, m.on_hand_after, m.unit_cost, m.reversal_of_movement_id,
  m.application_id, m.correlation_id, m.occurred_at, m.created_at, m.created_by`;

@Injectable()
export class QueryService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
    private readonly stock: StockService,
  ) {}

  /** Lọc kho theo quyền READ; trả null nếu chắc chắn rỗng. */
  private async warehouseFilter(ctx: TenantContext, column: RawBuilder<unknown>, warehouseId?: string): Promise<RawBuilder<unknown> | null> {
    if (warehouseId) {
      await this.access.assert(this.db, ctx, [warehouseId], 'READ');
      return sql`${column} = ${warehouseId.toLowerCase()}::uuid`;
    }
    const ids = await this.access.accessibleIds(this.db, ctx, 'READ');
    if (ids === 'ALL') return sql`TRUE`;
    if (!ids.length) return null;
    return sql`${column} = ANY(${ids}::uuid[])`;
  }

  private async itemFilter(ctx: TenantContext, itemId?: string, externalProductId?: string): Promise<string | null | undefined> {
    if (!itemId && !externalProductId) return undefined;
    try {
      const [r] = await this.stock.resolveItemRefs(this.db, ctx, [{ itemId, externalProductId }]);
      return r!.itemId;
    } catch (e) {
      if (e instanceof DomainError && e.code === 'NOT_FOUND') return null;
      throw e;
    }
  }

  /** Ngày hiện tại theo múi giờ tenant (hết hạn lô). */
  async tenantToday(db: Db, tenantId: string): Promise<string> {
    const t = await db.selectFrom('tenants').select('timezone').where('id', '=', tenantId).executeTakeFirstOrThrow();
    return localDate(new Date(), t.timezone);
  }

  async balances(ctx: TenantContext, q: { limit: number; cursor?: string; warehouseId?: string; itemId?: string; externalProductId?: string; batchId?: string; locationId?: string; includeZero?: boolean }) {
    const whFilter = await this.warehouseFilter(ctx, sql.ref('b.warehouse_id'), q.warehouseId);
    const itemId = await this.itemFilter(ctx, q.itemId, q.externalProductId);
    const zeroTotals = { onHand: '0', reserved: '0', available: '0', expired: '0' };
    if (!whFilter || itemId === null) return { data: [], totals: zeroTotals, page: EMPTY_PAGE };
    const conds: RawBuilder<unknown>[] = [sql`b.tenant_id = ${ctx.tenantId}::uuid`, whFilter];
    if (itemId) conds.push(sql`b.item_id = ${itemId}::uuid`);
    if (q.batchId) conds.push(sql`b.batch_id = ${q.batchId.toLowerCase()}::uuid`);
    if (q.locationId) conds.push(sql`b.location_id = ${q.locationId.toLowerCase()}::uuid`);
    if (!q.includeZero) conds.push(sql`(b.on_hand <> 0 OR b.reserved <> 0)`);
    const where = sql.join(conds, sql` AND `);
    const cursor = decodeCursor(q.cursor);
    const rows = (
      await sql<BalanceRow>`
        SELECT b.id, b.warehouse_id, w.code AS warehouse_code, b.item_id, i.sku, b.location_id, l.code AS location_code, l.path AS location_path, b.batch_id,
               bt.batch_number, bt.expires_on, bt.status AS batch_status, b.on_hand, b.reserved, b.updated_at
        FROM stock_balances b
        JOIN inventory_items i ON i.tenant_id = b.tenant_id AND i.id = b.item_id
        JOIN warehouses w ON w.tenant_id = b.tenant_id AND w.id = b.warehouse_id
        LEFT JOIN inventory_batches bt ON bt.tenant_id = b.tenant_id AND bt.id = b.batch_id
        LEFT JOIN warehouse_locations l ON l.tenant_id = b.tenant_id AND l.id = b.location_id
        WHERE ${where} ${cursor ? sql`AND b.id > ${cursor}::uuid` : sql``}
        ORDER BY b.id
        LIMIT ${q.limit + 1}`.execute(this.db)
    ).rows;
    const today = await this.tenantToday(this.db, ctx.tenantId);
    const totals = (
      await sql<{ on_hand: string | null; reserved: string | null; expired: string | null }>`
        SELECT sum(b.on_hand) AS on_hand, sum(b.reserved) AS reserved,
               sum(b.on_hand) FILTER (WHERE bt.expires_on < ${today}::date) AS expired
        FROM stock_balances b LEFT JOIN inventory_batches bt ON bt.tenant_id = b.tenant_id AND bt.id = b.batch_id
        WHERE ${where}`.execute(this.db)
    ).rows[0];
    const onHand = qty(totals?.on_hand ?? 0);
    const reserved = qty(totals?.reserved ?? 0);
    const page = toPage(rows, q.limit, (r) => r.id, (r) => ({
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code,
      itemId: r.item_id,
      sku: r.sku,
      locationId: r.location_id,
      location: r.location_id ? { id: r.location_id, code: r.location_code, path: r.location_path } : null,
      batchId: r.batch_id,
      batch: r.batch_id ? { id: r.batch_id, batchNumber: r.batch_number, expiresOn: r.expires_on, status: r.batch_status, expired: r.expires_on !== null && r.expires_on < today } : null,
      onHand: n(r.on_hand),
      reserved: n(r.reserved),
      available: fmt(qty(r.on_hand).sub(qty(r.reserved))),
      updatedAt: r.updated_at.toISOString(),
    }));
    return { ...page, totals: { onHand: fmt(onHand), reserved: fmt(reserved), available: fmt(onHand.sub(reserved)), expired: fmt(qty(totals?.expired ?? 0)) } };
  }

  async availability(ctx: TenantContext, input: { warehouseId?: string; items: { itemId?: string; externalProductId?: string }[]; excludeExpired?: boolean }) {
    const refs = await this.stock.resolveItemRefs(this.db, ctx, input.items);
    const whFilter = await this.warehouseFilter(ctx, sql.ref('b.warehouse_id'), input.warehouseId);
    const itemIds = [...new Set(refs.map((r) => r.itemId))];
    const exists = await this.db.selectFrom('inventory_items').select('id').where('tenant_id', '=', ctx.tenantId).where('id', 'in', itemIds).execute();
    const known = new Set(exists.map((e) => e.id));
    const missing = refs.findIndex((r) => !known.has(r.itemId));
    if (missing >= 0) throw new DomainError('NOT_FOUND', 'Không tìm thấy item', { lineNo: missing + 1, itemId: refs[missing]!.itemId });
    const sums = new Map<string, { on_hand: string; reserved: string }>();
    if (whFilter) {
      const rows = (
        await sql<{ item_id: string; on_hand: string; reserved: string }>`
          SELECT b.item_id, sum(b.on_hand) AS on_hand, sum(b.reserved) AS reserved
          FROM stock_balances b
          LEFT JOIN inventory_batches bt ON bt.tenant_id = b.tenant_id AND bt.id = b.batch_id
          WHERE b.tenant_id = ${ctx.tenantId}::uuid AND ${whFilter} AND b.item_id = ANY(${itemIds}::uuid[])
            ${input.excludeExpired ? sql`AND (bt.expires_on IS NULL OR bt.expires_on >= ${await this.tenantToday(this.db, ctx.tenantId)}::date)` : sql``}
          GROUP BY b.item_id`.execute(this.db)
      ).rows;
      for (const r of rows) sums.set(r.item_id, r);
    }
    return {
      data: refs.map((r) => {
        const s = sums.get(r.itemId);
        const onHand = s ? qty(s.on_hand) : ZERO;
        const reserved = s ? qty(s.reserved) : ZERO;
        return { itemId: r.itemId, externalProductId: r.externalProductId, warehouseId: input.warehouseId ?? null, onHand: fmt(onHand), reserved: fmt(reserved), available: fmt(onHand.sub(reserved)) };
      }),
    };
  }

  async ledger(ctx: TenantContext, q: { limit: number; cursor?: string; warehouseId?: string; itemId?: string; externalProductId?: string; batchId?: string; locationId?: string; documentType?: string; from?: string; to?: string }): Promise<Page<ReturnType<typeof movementDto>>> {
    const whFilter = await this.warehouseFilter(ctx, sql.ref('m.warehouse_id'), q.warehouseId);
    const itemId = await this.itemFilter(ctx, q.itemId, q.externalProductId);
    if (!whFilter || itemId === null) return { data: [], page: EMPTY_PAGE };
    const conds: RawBuilder<unknown>[] = [sql`m.tenant_id = ${ctx.tenantId}::uuid`, whFilter];
    if (itemId) conds.push(sql`m.item_id = ${itemId}::uuid`);
    if (q.batchId) conds.push(sql`m.batch_id = ${q.batchId.toLowerCase()}::uuid`);
    if (q.locationId) conds.push(sql`m.location_id = ${q.locationId.toLowerCase()}::uuid`);
    if (q.documentType) conds.push(sql`d.document_type = ${q.documentType}`);
    if (q.from) conds.push(sql`m.occurred_at >= ${q.from}::timestamptz`);
    if (q.to) conds.push(sql`m.occurred_at < ${q.to}::timestamptz`);
    const cursor = decodeCursor(q.cursor);
    if (cursor) conds.push(sql`m.seq < ${cursor}::bigint`);
    const rows = (
      await sql<MovementRow>`
        SELECT ${MOVEMENT_SELECT}
        FROM stock_movements m
        JOIN inventory_documents d ON d.tenant_id = m.tenant_id AND d.id = m.document_id
        JOIN inventory_items i ON i.tenant_id = m.tenant_id AND i.id = m.item_id
        WHERE ${sql.join(conds, sql` AND `)}
        ORDER BY m.seq DESC
        LIMIT ${q.limit + 1}`.execute(this.db)
    ).rows;
    return toPage(rows, q.limit, (r) => r.seq, movementDto);
  }

  private documentDto(d: {
    id: string; document_no: string; document_type: string; status: string; application_id: string; source_warehouse_id: string | null; target_warehouse_id: string | null;
    reason_code: string | null; external_ref_type: string | null; external_ref_id: string | null; reversal_of_document_id: string | null; occurred_at: Date; posted_at: Date | null;
    note: string | null; metadata: unknown; created_at: Date; created_by: string | null; version: number;
  }) {
    return {
      id: d.id,
      documentNo: d.document_no,
      type: d.document_type,
      status: d.status,
      applicationId: d.application_id,
      sourceWarehouseId: d.source_warehouse_id,
      targetWarehouseId: d.target_warehouse_id,
      reasonCode: d.reason_code,
      externalRef: d.external_ref_type && d.external_ref_id ? { type: d.external_ref_type, id: d.external_ref_id } : null,
      reversalOfDocumentId: d.reversal_of_document_id,
      occurredAt: d.occurred_at.toISOString(),
      postedAt: d.posted_at ? d.posted_at.toISOString() : null,
      note: d.note,
      metadata: d.metadata,
      createdAt: d.created_at.toISOString(),
      createdBy: d.created_by,
      version: d.version,
    };
  }

  async documents(ctx: TenantContext, q: { limit: number; cursor?: string; type?: string; externalRefType?: string; externalRefId?: string; from?: string; to?: string }) {
    const ids = await this.access.accessibleIds(this.db, ctx, 'READ');
    if (ids !== 'ALL' && !ids.length) return { data: [], page: EMPTY_PAGE };
    let query = this.db.selectFrom('inventory_documents as d').selectAll('d').where('d.tenant_id', '=', ctx.tenantId);
    if (ids !== 'ALL') query = query.where((eb) => eb.or([eb('d.source_warehouse_id', 'in', ids), eb('d.target_warehouse_id', 'in', ids)]));
    if (q.type) query = query.where('d.document_type', '=', q.type);
    if (q.externalRefType) query = query.where('d.external_ref_type', '=', q.externalRefType);
    if (q.externalRefId) query = query.where('d.external_ref_id', '=', q.externalRefId);
    if (q.from) query = query.where('d.occurred_at', '>=', new Date(q.from));
    if (q.to) query = query.where('d.occurred_at', '<', new Date(q.to));
    const cursor = decodeCursor(q.cursor);
    if (cursor) query = query.where('d.id', '<', cursor);
    const rows = await query.orderBy('d.id', 'desc').limit(q.limit + 1).execute();
    return toPage(rows, q.limit, (r) => r.id, (r) => this.documentDto(r));
  }

  async document(ctx: TenantContext, documentId: string) {
    const id = requireUuid(documentId, 'chứng từ');
    const d = await this.db.selectFrom('inventory_documents').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', '=', id).executeTakeFirst();
    if (!d) throw new DomainError('NOT_FOUND', 'Không tìm thấy chứng từ');
    const warehouses = [d.source_warehouse_id, d.target_warehouse_id].filter((x): x is string => Boolean(x));
    const ids = await this.access.accessibleIds(this.db, ctx, 'READ');
    if (ids !== 'ALL' && !warehouses.some((w) => ids.includes(w))) {
      throw new DomainError('WAREHOUSE_ACCESS_DENIED', 'Ứng dụng không có quyền READ trên kho của chứng từ', { warehouseIds: warehouses, permission: 'READ' });
    }
    const lines = await this.db
      .selectFrom('inventory_document_lines as l')
      .innerJoin('units_of_measure as u', (j) => j.onRef('u.id', '=', 'l.input_unit_id').onRef('u.tenant_id', '=', 'l.tenant_id'))
      .innerJoin('inventory_items as i', (j) => j.onRef('i.id', '=', 'l.item_id').onRef('i.tenant_id', '=', 'l.tenant_id'))
      .select(['l.id', 'l.line_no', 'l.item_id', 'i.sku', 'l.external_product_id', 'l.batch_id', 'l.source_location_id', 'l.target_location_id', 'l.quantity', 'l.input_quantity', 'u.code as input_unit', 'l.conversion_factor', 'l.unit_cost', 'l.direction', 'l.note'])
      .where('l.tenant_id', '=', ctx.tenantId)
      .where('l.document_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const movements = (
      await sql<MovementRow>`
        SELECT ${MOVEMENT_SELECT}
        FROM stock_movements m
        JOIN inventory_documents d ON d.tenant_id = m.tenant_id AND d.id = m.document_id
        JOIN inventory_items i ON i.tenant_id = m.tenant_id AND i.id = m.item_id
        WHERE m.tenant_id = ${ctx.tenantId}::uuid AND m.document_id = ${id}::uuid
        ORDER BY m.seq`.execute(this.db)
    ).rows;
    const lineSerials = lines.length
      ? await this.db
          .selectFrom('inventory_document_line_serials as ls')
          .innerJoin('inventory_serials as s', (j) => j.onRef('s.tenant_id', '=', 'ls.tenant_id').onRef('s.id', '=', 'ls.serial_id'))
          .select(['ls.document_line_id', 's.serial_number'])
          .where('ls.tenant_id', '=', ctx.tenantId)
          .where('ls.document_line_id', 'in', lines.map((l) => l.id))
          .orderBy('s.serial_number')
          .execute()
      : [];
    const serialsByLine = new Map<string, string[]>();
    for (const r of lineSerials) serialsByLine.set(r.document_line_id, [...(serialsByLine.get(r.document_line_id) ?? []), r.serial_number]);
    const reversal = await this.db.selectFrom('inventory_documents').select(['id', 'document_no']).where('tenant_id', '=', ctx.tenantId).where('reversal_of_document_id', '=', id).executeTakeFirst();
    return {
      ...this.documentDto(d),
      reversedBy: reversal ? { id: reversal.id, documentNo: reversal.document_no } : null,
      lines: lines.map((l) => ({
        id: l.id,
        lineNo: l.line_no,
        itemId: l.item_id,
        sku: l.sku,
        externalProductId: l.external_product_id,
        batchId: l.batch_id,
        sourceLocationId: l.source_location_id,
        targetLocationId: l.target_location_id,
        quantity: n(l.quantity),
        inputQuantity: n(l.input_quantity),
        inputUnit: l.input_unit,
        conversionFactor: n(l.conversion_factor),
        unitCost: nn(l.unit_cost),
        direction: l.direction === 1 ? 'IN' : l.direction === -1 ? 'OUT' : null,
        note: l.note,
        ...(serialsByLine.has(l.id) ? { serials: serialsByLine.get(l.id)! } : {}),
      })),
      movements: movements.map(movementDto),
    };
  }
}
