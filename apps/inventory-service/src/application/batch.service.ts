import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { UpdateBatchInput } from '@inventory-platform/contracts';
import { DomainError, fmt, qty, ZERO } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { writeOutbox } from '../infrastructure/outbox.js';
import type { TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage } from '../shared/ids.js';
import { n } from '../shared/numbers.js';
import { DB } from '../shared/tokens.js';
import { QueryService } from './query.service.js';
import { StockService } from './stock.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

interface BatchRow {
  id: string;
  item_id: string;
  sku: string;
  batch_number: string;
  manufactured_on: string | null;
  expires_on: string | null;
  status: string;
  supplier_code: string | null;
  first_received_at: Date | null;
  metadata: unknown;
  version: number;
  created_at: Date;
  updated_at: Date;
  on_hand: string | null;
}

/** Chuyển trạng thái hợp lệ. CLOSED là cuối (chỉ khi hết tồn mọi kho). */
const TRANSITIONS: Record<string, readonly string[]> = {
  ACTIVE: ['QUARANTINE', 'RECALLED', 'CLOSED'],
  QUARANTINE: ['ACTIVE', 'RECALLED', 'CLOSED'],
  RECALLED: ['QUARANTINE', 'CLOSED'],
  CLOSED: [],
};

/** P2-01: lô độc lập với kho — truy xuất xuyên kho, tồn theo kho nằm ở stock_balances. */
@Injectable()
export class BatchService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
    private readonly stock: StockService,
    private readonly queries: QueryService,
  ) {}

  private dto(r: BatchRow, today: string) {
    return {
      id: r.id,
      itemId: r.item_id,
      sku: r.sku,
      batchNumber: r.batch_number,
      manufacturedOn: r.manufactured_on,
      expiresOn: r.expires_on,
      expired: r.expires_on !== null && r.expires_on < today,
      status: r.status,
      supplierCode: r.supplier_code,
      firstReceivedAt: r.first_received_at ? r.first_received_at.toISOString() : null,
      /** Tổng on hand trên các kho app có quyền READ. */
      onHand: n(r.on_hand ?? '0'),
      metadata: r.metadata,
      version: r.version,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  }

  private async rows(db: Db, ctx: TenantContext, where: ReturnType<typeof sql>, limit?: number) {
    const ids = await this.access.accessibleIds(db, ctx, 'READ');
    const whCond = ids === 'ALL' ? sql`TRUE` : ids.length ? sql`sb.warehouse_id = ANY(${ids}::uuid[])` : sql`FALSE`;
    return (
      await sql<BatchRow>`
        SELECT bt.id, bt.item_id, i.sku, bt.batch_number, bt.manufactured_on, bt.expires_on, bt.status, s.code AS supplier_code,
               bt.first_received_at, bt.metadata, bt.version, bt.created_at, bt.updated_at,
               (SELECT sum(sb.on_hand) FROM stock_balances sb WHERE sb.tenant_id = bt.tenant_id AND sb.batch_id = bt.id AND ${whCond}) AS on_hand
        FROM inventory_batches bt
        JOIN inventory_items i ON i.tenant_id = bt.tenant_id AND i.id = bt.item_id
        LEFT JOIN suppliers s ON s.tenant_id = bt.tenant_id AND s.id = bt.supplier_id
        WHERE bt.tenant_id = ${ctx.tenantId}::uuid AND ${where}
        ORDER BY bt.id
        ${limit ? sql`LIMIT ${limit}` : sql``}`.execute(db)
    ).rows;
  }

  async list(ctx: TenantContext, q: { limit: number; cursor?: string; itemId?: string; externalProductId?: string; batchNumber?: string; status?: string; expiringBefore?: string }) {
    const conds = [sql`TRUE`];
    if (q.itemId || q.externalProductId) {
      let itemId: string;
      try {
        itemId = (await this.stock.resolveItemRefs(this.db, ctx, [{ itemId: q.itemId, externalProductId: q.externalProductId }]))[0]!.itemId;
      } catch (e) {
        if (e instanceof DomainError && e.code === 'NOT_FOUND') return { data: [], page: { nextCursor: null, hasMore: false } };
        throw e;
      }
      conds.push(sql`bt.item_id = ${itemId}::uuid`);
    }
    if (q.batchNumber) conds.push(sql`bt.batch_number = ${q.batchNumber}`);
    if (q.status) conds.push(sql`bt.status = ${q.status}`);
    if (q.expiringBefore) conds.push(sql`bt.expires_on < ${q.expiringBefore}::date`);
    const cursor = decodeCursor(q.cursor);
    if (cursor) conds.push(sql`bt.id > ${cursor}::uuid`);
    const today = await this.queries.tenantToday(this.db, ctx.tenantId);
    const rows = await this.rows(this.db, ctx, sql.join(conds, sql` AND `), q.limit + 1);
    return toPage(rows, q.limit, (r) => r.id, (r) => this.dto(r, today));
  }

  async get(ctx: TenantContext, batchId: string) {
    const id = requireUuid(batchId, 'lô');
    const [row] = await this.rows(this.db, ctx, sql`bt.id = ${id}::uuid`);
    if (!row) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô');
    const today = await this.queries.tenantToday(this.db, ctx.tenantId);
    const balances = await this.queries.balances(ctx, { limit: 200, batchId: id });
    return { ...this.dto(row, today), balances: balances.data, totals: balances.totals };
  }

  async history(ctx: TenantContext, batchId: string, q: { limit: number; cursor?: string; warehouseId?: string }) {
    const id = requireUuid(batchId, 'lô');
    const exists = await this.db.selectFrom('inventory_batches').select('id').where('tenant_id', '=', ctx.tenantId).where('id', '=', id).executeTakeFirst();
    if (!exists) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô');
    return this.queries.ledger(ctx, { ...q, batchId: id });
  }

  async update(trx: Db, ctx: TenantContext, batchId: string, input: UpdateBatchInput): Promise<MutationResult<ReturnType<BatchService['dto']>>> {
    const id = requireUuid(batchId, 'lô');
    const batch = await trx.selectFrom('inventory_batches').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!batch) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô');
    if (batch.version !== input.version) throw new DomainError('VERSION_CONFLICT', 'Lô đã bị thay đổi bởi request khác', { currentVersion: batch.version });
    // trạng thái lô ảnh hưởng mọi kho đang giữ lô → cần quyền WRITE trên tất cả các kho đó
    const holding = await trx
      .selectFrom('stock_balances')
      .select(['warehouse_id', 'on_hand', 'reserved'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('batch_id', '=', id)
      .where((eb) => eb.or([eb('on_hand', '<>', '0'), eb('reserved', '<>', '0')]))
      .execute();
    const holdingIds = [...new Set(holding.map((h) => h.warehouse_id))];
    if (holdingIds.length) await this.access.assert(trx, ctx, holdingIds, 'WRITE');
    if (input.status !== batch.status) {
      if (!TRANSITIONS[batch.status]?.includes(input.status)) {
        throw new DomainError('BUSINESS_RULE_VIOLATION', 'Không chuyển được lô từ ' + batch.status + ' sang ' + input.status, { from: batch.status, to: input.status });
      }
      if (input.status === 'CLOSED') {
        const left = holding.reduce((s, h) => s.add(qty(h.on_hand)), ZERO);
        if (left.gt(0)) throw new DomainError('BUSINESS_RULE_VIOLATION', 'Lô còn tồn, không đóng được', { onHand: fmt(left) });
      }
      // item lock: đổi trạng thái tuần tự với posting đang phân bổ lô của item
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.tenantId + ':' + batch.item_id}, 0))`.execute(trx);
      await trx.updateTable('inventory_batches').set({ status: input.status, version: sql`version + 1` }).where('tenant_id', '=', ctx.tenantId).where('id', '=', id).execute();
      await writeAudit(trx, ctx, {
        action: 'batch.status_changed',
        resourceType: 'batch',
        resourceId: id,
        changes: { from: batch.status, to: input.status, reasonCode: input.reasonCode ?? null, note: input.note ?? null },
      });
      await writeOutbox(trx, {
        tenantId: ctx.tenantId,
        type: 'inventory.batch.status_changed',
        aggregateType: 'batch',
        aggregateId: id,
        correlationId: ctx.requestId,
        data: { batchId: id, itemId: batch.item_id, batchNumber: batch.batch_number, from: batch.status, to: input.status, reasonCode: input.reasonCode ?? null },
      });
    }
    const [row] = await this.rows(trx, ctx, sql`bt.id = ${id}::uuid`);
    const today = await this.queries.tenantToday(trx, ctx.tenantId);
    return { status: 200, body: this.dto(row!, today), resourceType: 'batch', resourceId: id };
  }
}
