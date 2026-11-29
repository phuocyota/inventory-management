import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import { WAREHOUSE_PERMISSIONS, type CreateWarehouseInput, type UpdateWarehouseInput } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { WarehousesTable } from '../db/types.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { decodeCursor, toPage, uuidv7, type Page } from '../shared/ids.js';
import { DB } from '../shared/tokens.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

export function warehouseDto(w: Selectable<WarehousesTable>) {
  return {
    id: w.id,
    code: w.code,
    name: w.name,
    warehouseType: w.warehouse_type,
    parentWarehouseId: w.parent_warehouse_id,
    locationRequired: w.location_required,
    status: w.status,
    address: w.address ?? null,
    metadata: w.metadata,
    version: w.version,
    createdAt: w.created_at.toISOString(),
    updatedAt: w.updated_at.toISOString(),
  };
}
export type WarehouseDto = ReturnType<typeof warehouseDto>;

@Injectable()
export class WarehouseService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
  ) {}

  async create(trx: Db, ctx: TenantContext, input: CreateWarehouseInput): Promise<MutationResult<WarehouseDto>> {
    if (input.parentWarehouseId) await this.access.assert(trx, ctx, [input.parentWarehouseId], 'READ');
    const dup = await trx.selectFrom('warehouses').select('id').where('tenant_id', '=', ctx.tenantId).where('code', '=', input.code).executeTakeFirst();
    if (dup) throw new DomainError('ALREADY_EXISTS', 'Mã kho đã tồn tại trong tenant', { code: input.code });
    const row = await trx
      .insertInto('warehouses')
      .values({
        id: uuidv7(),
        tenant_id: ctx.tenantId,
        code: input.code,
        name: input.name,
        warehouse_type: input.warehouseType,
        parent_warehouse_id: input.parentWarehouseId ?? null,
        location_required: input.locationRequired,
        address: input.address ? JSON.stringify(input.address) : null,
        metadata: JSON.stringify(input.metadata ?? {}),
        created_by: actorOf(ctx),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (!ctx.allWarehouses) {
      // app tạo kho được toàn quyền trên kho đó
      await trx
        .insertInto('warehouse_access_grants')
        .values({ tenant_id: ctx.tenantId, application_id: ctx.applicationId, warehouse_id: row.id, permissions: [...WAREHOUSE_PERMISSIONS], created_by: actorOf(ctx) })
        .execute();
    }
    await writeAudit(trx, ctx, { action: 'warehouse.created', resourceType: 'warehouse', resourceId: row.id, changes: { after: warehouseDto(row) } });
    return { status: 201, body: warehouseDto(row), resourceType: 'warehouse', resourceId: row.id };
  }

  async list(ctx: TenantContext, q: { limit: number; cursor?: string; status?: string }): Promise<Page<WarehouseDto>> {
    const ids = await this.access.accessibleIds(this.db, ctx, 'READ');
    if (ids !== 'ALL' && ids.length === 0) return { data: [], page: { nextCursor: null, hasMore: false } };
    const cursor = decodeCursor(q.cursor);
    let query = this.db.selectFrom('warehouses').selectAll().where('tenant_id', '=', ctx.tenantId);
    if (ids !== 'ALL') query = query.where('id', 'in', ids);
    if (q.status) query = query.where('status', '=', q.status);
    if (cursor) query = query.where('id', '>', cursor);
    const rows = await query.orderBy('id').limit(q.limit + 1).execute();
    return toPage(rows, q.limit, (r) => r.id, warehouseDto);
  }

  async get(ctx: TenantContext, id: string): Promise<WarehouseDto> {
    const m = await this.access.assert(this.db, ctx, [id], 'READ');
    return warehouseDto(m.get(id)!);
  }

  async update(trx: Db, ctx: TenantContext, id: string, input: UpdateWarehouseInput): Promise<MutationResult<WarehouseDto>> {
    await this.access.assert(trx, ctx, [id], 'WRITE');
    const before = await trx.selectFrom('warehouses').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    if (before.version !== input.version) {
      throw new DomainError('VERSION_CONFLICT', 'Kho đã bị thay đổi bởi request khác', { currentVersion: before.version });
    }
    if (input.status === 'ARCHIVED' && before.status !== 'ARCHIVED') {
      const stock = await trx
        .selectFrom('stock_balances')
        .select('id')
        .where('tenant_id', '=', ctx.tenantId)
        .where('warehouse_id', '=', id)
        .where((eb) => eb.or([eb('on_hand', '<>', '0'), eb('reserved', '<>', '0')]))
        .limit(1)
        .executeTakeFirst();
      if (stock) throw new DomainError('ARCHIVE_NOT_ALLOWED', 'Chỉ archive được kho có tồn bằng 0');
    }
    if (input.locationRequired === true && !before.location_required) {
      // posting giữ FOR SHARE trên kho ⇒ sau FOR UPDATE ở trên không còn ai ghi tồn không-location chen vào
      const unlocated = await trx
        .selectFrom('stock_balances')
        .select('id')
        .where('tenant_id', '=', ctx.tenantId)
        .where('warehouse_id', '=', id)
        .where('location_id', 'is', null)
        .where((eb) => eb.or([eb('on_hand', '<>', '0'), eb('reserved', '<>', '0')]))
        .limit(1)
        .executeTakeFirst();
      if (unlocated) throw new DomainError('UNLOCATED_STOCK_EXISTS', 'Kho còn tồn không gắn location: chuyển hàng vào location trước khi bật locationRequired');
    }
    const after = await trx
      .updateTable('warehouses')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.locationRequired !== undefined ? { location_required: input.locationRequired } : {}),
        ...(input.address !== undefined ? { address: input.address === null ? null : JSON.stringify(input.address) } : {}),
        ...(input.metadata !== undefined ? { metadata: JSON.stringify(input.metadata) } : {}),
        version: sql`version + 1`,
      })
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeAudit(trx, ctx, { action: 'warehouse.updated', resourceType: 'warehouse', resourceId: id, changes: { before: warehouseDto(before), after: warehouseDto(after) } });
    return { status: 200, body: warehouseDto(after), resourceType: 'warehouse', resourceId: id };
  }
}
