import { Inject, Injectable } from '@nestjs/common';
import { sql, type RawBuilder } from 'kysely';
import { DomainError } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage } from '../shared/ids.js';
import { n } from '../shared/numbers.js';
import { DB } from '../shared/tokens.js';
import { StockService } from './stock.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

interface SerialRow {
  id: string;
  item_id: string;
  sku: string;
  serial_number: string;
  uniqueness_scope: string;
  status: string;
  warehouse_id: string | null;
  warehouse_code: string | null;
  location_id: string | null;
  batch_id: string | null;
  metadata: unknown;
  version: number;
  created_at: Date;
  updated_at: Date;
  lm_id: string | null;
  lm_seq: string | null;
  lm_type: string | null;
  lm_warehouse_id: string | null;
  lm_occurred_at: Date | null;
  lm_document_id: string | null;
  lm_document_no: string | null;
  lm_document_type: string | null;
}

interface HistoryRow {
  movement_id: string;
  seq: string;
  movement_type: string;
  warehouse_id: string;
  warehouse_code: string;
  quantity: string;
  document_id: string;
  document_no: string;
  document_type: string;
  from_status: string | null;
  to_status: string;
  occurred_at: Date;
  created_by: string | null;
}

const EMPTY_PAGE = { nextCursor: null, hasMore: false };

/**
 * P2-03: tra cứu serial. Serial hiển thị với app nếu app có quyền READ trên kho hiện tại của serial,
 * hoặc (serial đã rời kho) trên kho của movement cuối. Không có quyền → 404 (không lộ sự tồn tại).
 */
@Injectable()
export class SerialService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
    private readonly stock: StockService,
  ) {}

  private dto(r: SerialRow) {
    return {
      id: r.id,
      itemId: r.item_id,
      sku: r.sku,
      serialNumber: r.serial_number,
      uniquenessScope: r.uniqueness_scope,
      status: r.status,
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code,
      locationId: r.location_id,
      batchId: r.batch_id,
      lastMovement: r.lm_id
        ? {
            id: r.lm_id,
            seq: r.lm_seq,
            movementType: r.lm_type,
            warehouseId: r.lm_warehouse_id,
            documentId: r.lm_document_id,
            documentNo: r.lm_document_no,
            documentType: r.lm_document_type,
            occurredAt: r.lm_occurred_at!.toISOString(),
          }
        : null,
      metadata: r.metadata,
      version: r.version,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  }

  private async visibility(ctx: TenantContext): Promise<RawBuilder<unknown> | null> {
    const ids = await this.access.accessibleIds(this.db, ctx, 'READ');
    if (ids === 'ALL') return sql`TRUE`;
    if (!ids.length) return null;
    return sql`coalesce(s.warehouse_id, lm.warehouse_id) = ANY(${ids}::uuid[])`;
  }

  private async rows(ctx: TenantContext, where: RawBuilder<unknown>, limit?: number): Promise<SerialRow[]> {
    const visible = await this.visibility(ctx);
    if (!visible) return [];
    return (
      await sql<SerialRow>`
        SELECT s.id, s.item_id, i.sku, s.serial_number, s.uniqueness_scope, s.status, s.warehouse_id, w.code AS warehouse_code,
               s.location_id, s.batch_id, s.metadata, s.version, s.created_at, s.updated_at,
               lm.id AS lm_id, lm.seq AS lm_seq, lm.movement_type AS lm_type, lm.warehouse_id AS lm_warehouse_id, lm.occurred_at AS lm_occurred_at,
               d.id AS lm_document_id, d.document_no AS lm_document_no, d.document_type AS lm_document_type
        FROM inventory_serials s
        JOIN inventory_items i ON i.tenant_id = s.tenant_id AND i.id = s.item_id
        LEFT JOIN warehouses w ON w.tenant_id = s.tenant_id AND w.id = s.warehouse_id
        LEFT JOIN stock_movements lm ON lm.tenant_id = s.tenant_id AND lm.id = s.last_movement_id
        LEFT JOIN inventory_documents d ON d.tenant_id = lm.tenant_id AND d.id = lm.document_id
        WHERE s.tenant_id = ${ctx.tenantId}::uuid AND ${visible} AND ${where}
        ORDER BY s.id
        ${limit ? sql`LIMIT ${limit}` : sql``}`.execute(this.db)
    ).rows;
  }

  private async one(ctx: TenantContext, serialId: string): Promise<SerialRow> {
    const id = requireUuid(serialId, 'serial');
    const [row] = await this.rows(ctx, sql`s.id = ${id}::uuid`);
    if (!row) throw new DomainError('NOT_FOUND', 'Không tìm thấy serial');
    return row;
  }

  async list(ctx: TenantContext, q: { limit: number; cursor?: string; itemId?: string; externalProductId?: string; serialNumber?: string; status?: string; warehouseId?: string; locationId?: string }) {
    const conds: RawBuilder<unknown>[] = [sql`TRUE`];
    if (q.itemId || q.externalProductId) {
      try {
        const [r] = await this.stock.resolveItemRefs(this.db, ctx, [{ itemId: q.itemId, externalProductId: q.externalProductId }]);
        conds.push(sql`s.item_id = ${r!.itemId}::uuid`);
      } catch (e) {
        if (e instanceof DomainError && e.code === 'NOT_FOUND') return { data: [], page: EMPTY_PAGE };
        throw e;
      }
    }
    if (q.warehouseId) {
      await this.access.assert(this.db, ctx, [q.warehouseId], 'READ');
      conds.push(sql`s.warehouse_id = ${q.warehouseId.toLowerCase()}::uuid`);
    }
    if (q.locationId) conds.push(sql`s.location_id = ${q.locationId.toLowerCase()}::uuid`);
    if (q.serialNumber) conds.push(sql`s.serial_number = ${q.serialNumber}`);
    if (q.status) conds.push(sql`s.status = ${q.status}`);
    const cursor = decodeCursor(q.cursor);
    if (cursor) conds.push(sql`s.id > ${cursor}::uuid`);
    const rows = await this.rows(ctx, sql.join(conds, sql` AND `), q.limit + 1);
    return toPage(rows, q.limit, (r) => r.id, (r) => this.dto(r));
  }

  async get(ctx: TenantContext, serialId: string) {
    return this.dto(await this.one(ctx, serialId));
  }

  /** Vị trí hiện tại; serial đã rời kho → inStock=false + kho cuối cùng từng giữ. */
  async location(ctx: TenantContext, serialId: string) {
    const r = await this.one(ctx, serialId);
    return {
      serialId: r.id,
      serialNumber: r.serial_number,
      itemId: r.item_id,
      status: r.status,
      inStock: r.warehouse_id !== null,
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code,
      locationId: r.location_id,
      lastKnownWarehouseId: r.warehouse_id ?? r.lm_warehouse_id,
      lastMovement: this.dto(r).lastMovement,
    };
  }

  /** Lịch sử chuyển trạng thái (stock_movement_serials), seq giảm dần; chỉ movement ở kho app có quyền READ. */
  async history(ctx: TenantContext, serialId: string, q: { limit: number; cursor?: string }) {
    const s = await this.one(ctx, serialId);
    const ids = await this.access.accessibleIds(this.db, ctx, 'READ');
    const wh = ids === 'ALL' ? sql`TRUE` : ids.length ? sql`m.warehouse_id = ANY(${ids}::uuid[])` : sql`FALSE`;
    const cursor = decodeCursor(q.cursor);
    const rows = (
      await sql<HistoryRow>`
        SELECT m.id AS movement_id, m.seq, m.movement_type, m.warehouse_id, w.code AS warehouse_code, m.quantity,
               d.id AS document_id, d.document_no, d.document_type, ms.from_status, ms.to_status, m.occurred_at, m.created_by
        FROM stock_movement_serials ms
        JOIN stock_movements m ON m.tenant_id = ms.tenant_id AND m.id = ms.movement_id
        JOIN inventory_documents d ON d.tenant_id = m.tenant_id AND d.id = m.document_id
        JOIN warehouses w ON w.tenant_id = m.tenant_id AND w.id = m.warehouse_id
        WHERE ms.tenant_id = ${ctx.tenantId}::uuid AND ms.serial_id = ${s.id}::uuid AND ${wh}
          ${cursor ? sql`AND m.seq < ${cursor}::bigint` : sql``}
        ORDER BY m.seq DESC
        LIMIT ${q.limit + 1}`.execute(this.db)
    ).rows;
    return toPage(rows, q.limit, (r) => r.seq, (r) => ({
      movementId: r.movement_id,
      seq: r.seq,
      movementType: r.movement_type,
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code,
      quantity: n(r.quantity),
      documentId: r.document_id,
      documentNo: r.document_no,
      documentType: r.document_type,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      occurredAt: r.occurred_at.toISOString(),
      createdBy: r.created_by,
    }));
  }
}
