import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { CreateLocationInput, UpdateLocationInput } from '@inventory-platform/contracts';
import { DomainError, locationPath } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { WarehouseLocationsTable } from '../db/types.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage, uuidv7, type Page } from '../shared/ids.js';
import { DB } from '../shared/tokens.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

type LocationRow = Selectable<WarehouseLocationsTable>;

export function locationDto(l: LocationRow) {
  return {
    id: l.id,
    warehouseId: l.warehouse_id,
    parentLocationId: l.parent_location_id,
    code: l.code,
    name: l.name,
    locationType: l.location_type,
    path: l.path,
    isPickable: l.is_pickable,
    status: l.status,
    metadata: l.metadata,
    version: l.version,
    createdAt: l.created_at.toISOString(),
    updatedAt: l.updated_at.toISOString(),
  };
}
export type LocationDto = ReturnType<typeof locationDto>;

/**
 * P2-07 location trong kho (cây ZONE/AISLE/RACK/SHELF/BIN/SLOT, path vật chất hóa). Mã + cha bất biến (path phụ thuộc).
 * Khóa: tạo con giữ FOR UPDATE location cha; PATCH giữ FOR UPDATE cha (nếu có) rồi chính nó (tổ tiên trước).
 * Posting giữ FOR SHARE location của các chân ⇒ không chen được giữa kiểm tra (lá, trạng thái, tồn) và ghi.
 */
@Injectable()
export class LocationService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
  ) {}

  async create(trx: Db, ctx: TenantContext, warehouseId: string, input: CreateLocationInput): Promise<MutationResult<LocationDto>> {
    const t = ctx.tenantId;
    const wh = (await this.access.assert(trx, ctx, [warehouseId], 'WRITE')).get(warehouseId)!;
    if (wh.status === 'ARCHIVED') throw new DomainError('WAREHOUSE_NOT_ACTIVE', 'Kho đã ARCHIVED', { warehouseIds: [warehouseId] });
    let parentPath: string | null = null;
    const parentId = input.parentLocationId?.toLowerCase() ?? null;
    if (parentId) {
      const parent = await trx
        .selectFrom('warehouse_locations')
        .selectAll()
        .where('tenant_id', '=', t)
        .where('warehouse_id', '=', warehouseId)
        .where('id', '=', parentId)
        .forUpdate()
        .executeTakeFirst();
      if (!parent) throw new DomainError('NOT_FOUND', 'Không tìm thấy location cha trong kho', { parentLocationId: parentId });
      if (parent.status !== 'ACTIVE') throw new DomainError('LOCATION_NOT_ACTIVE', 'Location cha không ACTIVE', { parentLocationId: parentId, status: parent.status });
      // hàng chỉ nằm ở location lá: cha đang có tồn thì không thêm con được
      if (await this.hasStock(trx, t, parentId)) throw new DomainError('LOCATION_HAS_STOCK', 'Location cha đang có tồn, không thêm location con được', { parentLocationId: parentId });
      parentPath = parent.path;
    }
    const row = await trx
      .insertInto('warehouse_locations')
      .values({
        id: uuidv7(),
        tenant_id: t,
        warehouse_id: warehouseId,
        parent_location_id: parentId,
        code: input.code,
        name: input.name ?? null,
        location_type: input.locationType,
        path: locationPath(parentPath, input.code),
        is_pickable: input.isPickable,
        metadata: JSON.stringify(input.metadata ?? {}),
        created_by: actorOf(ctx),
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'warehouse_id', 'code']).doNothing())
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new DomainError('ALREADY_EXISTS', 'Mã location đã tồn tại trong kho', { code: input.code });
    await writeAudit(trx, ctx, { action: 'location.created', resourceType: 'warehouse_location', resourceId: row.id, changes: { after: locationDto(row) } });
    return { status: 201, body: locationDto(row), resourceType: 'warehouse_location', resourceId: row.id };
  }

  async list(
    ctx: TenantContext,
    warehouseId: string,
    q: { limit: number; cursor?: string; status?: string; parentLocationId?: string; rootOnly?: boolean; pathPrefix?: string },
  ): Promise<Page<LocationDto>> {
    await this.access.assert(this.db, ctx, [warehouseId], 'READ');
    let query = this.db.selectFrom('warehouse_locations').selectAll().where('tenant_id', '=', ctx.tenantId).where('warehouse_id', '=', warehouseId);
    if (q.status) query = query.where('status', '=', q.status);
    if (q.parentLocationId) query = query.where('parent_location_id', '=', q.parentLocationId.toLowerCase());
    if (q.rootOnly) query = query.where('parent_location_id', 'is', null);
    if (q.pathPrefix) query = query.where(sql<boolean>`path LIKE ${q.pathPrefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'}`);
    const cursor = decodeCursor(q.cursor);
    if (cursor) query = query.where('id', '>', cursor);
    const rows = await query.orderBy('id').limit(q.limit + 1).execute();
    return toPage(rows, q.limit, (r) => r.id, locationDto);
  }

  async get(ctx: TenantContext, warehouseId: string, locationId: string): Promise<LocationDto> {
    await this.access.assert(this.db, ctx, [warehouseId], 'READ');
    const row = await this.find(this.db, ctx.tenantId, warehouseId, requireUuid(locationId, 'location'));
    return locationDto(row);
  }

  async update(trx: Db, ctx: TenantContext, warehouseId: string, locationId: string, input: UpdateLocationInput): Promise<MutationResult<LocationDto>> {
    const t = ctx.tenantId;
    await this.access.assert(trx, ctx, [warehouseId], 'WRITE');
    const id = requireUuid(locationId, 'location');
    const head = await this.find(trx, t, warehouseId, id);
    // tổ tiên trước: khóa cha (chặn archive cha song song với kích hoạt con) rồi chính nó
    const parent = head.parent_location_id
      ? await trx.selectFrom('warehouse_locations').selectAll().where('tenant_id', '=', t).where('id', '=', head.parent_location_id).forUpdate().executeTakeFirstOrThrow()
      : null;
    const before = await trx.selectFrom('warehouse_locations').selectAll().where('tenant_id', '=', t).where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    if (before.version !== input.version) throw new DomainError('VERSION_CONFLICT', 'Location đã bị thay đổi bởi request khác', { currentVersion: before.version });
    if (input.status && input.status !== before.status) {
      if (input.status === 'ARCHIVED') {
        if (await this.hasStock(trx, t, id)) throw new DomainError('LOCATION_HAS_STOCK', 'Chỉ archive được location không còn tồn/serial', { locationId: id });
        const child = await trx
          .selectFrom('warehouse_locations')
          .select('id')
          .where('tenant_id', '=', t)
          .where('parent_location_id', '=', id)
          .where('status', '<>', 'ARCHIVED')
          .limit(1)
          .executeTakeFirst();
        if (child) throw new DomainError('ARCHIVE_NOT_ALLOWED', 'Archive các location con trước', { locationId: id, childLocationId: child.id });
      } else if (parent && parent.status === 'ARCHIVED') {
        throw new DomainError('LOCATION_NOT_ACTIVE', 'Location cha đã ARCHIVED', { parentLocationId: parent.id });
      }
    }
    const after = await trx
      .updateTable('warehouse_locations')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.isPickable !== undefined ? { is_pickable: input.isPickable } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.metadata !== undefined ? { metadata: JSON.stringify(input.metadata) } : {}),
        version: sql`version + 1`,
      })
      .where('tenant_id', '=', t)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeAudit(trx, ctx, { action: 'location.updated', resourceType: 'warehouse_location', resourceId: id, changes: { before: locationDto(before), after: locationDto(after) } });
    return { status: 200, body: locationDto(after), resourceType: 'warehouse_location', resourceId: id };
  }

  private async find(db: Db, t: string, warehouseId: string, id: string): Promise<LocationRow> {
    const row = await db.selectFrom('warehouse_locations').selectAll().where('tenant_id', '=', t).where('warehouse_id', '=', warehouseId).where('id', '=', id).executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 'Không tìm thấy location', { locationId: id });
    return row;
  }

  /** Còn tồn (on hand/reserved) hoặc serial đang nằm ở location. */
  private async hasStock(db: Db, t: string, locationId: string): Promise<boolean> {
    const b = await db
      .selectFrom('stock_balances')
      .select('id')
      .where('tenant_id', '=', t)
      .where('location_id', '=', locationId)
      .where((eb) => eb.or([eb('on_hand', '<>', '0'), eb('reserved', '<>', '0')]))
      .limit(1)
      .executeTakeFirst();
    if (b) return true;
    const s = await db.selectFrom('inventory_serials').select('id').where('tenant_id', '=', t).where('location_id', '=', locationId).limit(1).executeTakeFirst();
    return Boolean(s);
  }
}
