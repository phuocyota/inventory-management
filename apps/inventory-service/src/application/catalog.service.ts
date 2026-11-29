import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { CreateItemInput, CreateUnitInput, UpdateItemInput } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { InventoryItemsTable, UnitsTable } from '../db/types.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { writeOutbox } from '../infrastructure/outbox.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { decodeCursor, isUuid, requireUuid, toPage, uuidv7, type Page } from '../shared/ids.js';
import { n, nn } from '../shared/numbers.js';
import { DB } from '../shared/tokens.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

type UnitRow = Selectable<UnitsTable>;
type ItemRow = Selectable<InventoryItemsTable>;

export function unitDto(u: UnitRow) {
  return {
    id: u.id,
    code: u.code,
    name: u.name,
    dimension: u.dimension,
    factorToDimensionBase: n(u.factor_to_dimension_base),
    allowsFraction: u.allows_fraction,
    status: u.status,
  };
}

export interface MappingDto {
  id: string;
  applicationCode: string;
  externalProductId: string;
  defaultUnit: string | null;
  status: string;
}

export interface ItemDto {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  trackingType: string;
  serialUniquenessScope: string;
  allocationStrategy: string;
  requireExpiryDate: boolean;
  defaultShelfLifeDays: number | null;
  baseUnit: { id: string; code: string };
  lowStockThreshold: string | null;
  status: string;
  metadata: unknown;
  version: number;
  createdAt: string;
  updatedAt: string;
  unitConversions: { id: string; unit: { id: string; code: string }; factorToBase: string }[];
  mappings: MappingDto[];
}

/** Phase 2: QUANTITY + BATCH + SERIAL + BATCH_SERIAL (P2-04). */
function assertSupportedTracking(trackingType: string): void {
  if (trackingType !== 'QUANTITY' && trackingType !== 'BATCH' && trackingType !== 'SERIAL' && trackingType !== 'BATCH_SERIAL') {
    throw new DomainError('TRACKING_TYPE_NOT_SUPPORTED', 'Chưa hỗ trợ trackingType ' + trackingType, { trackingType });
  }
}

/** Item serial: mỗi serial là 1 đơn vị cơ sở ⇒ đơn vị cơ sở phải nguyên (allowsFraction=false). */
function assertSerialBaseUnit(trackingType: string, base: { code: string; allows_fraction: boolean }): void {
  if ((trackingType === 'SERIAL' || trackingType === 'BATCH_SERIAL') && base.allows_fraction) {
    throw new DomainError('VALIDATION_FAILED', 'Item serial cần đơn vị cơ sở không cho phép số lẻ', { baseUnit: base.code, trackingType });
  }
}

@Injectable()
export class CatalogService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
  ) {}

  // ---------- Units ----------
  async listUnits(ctx: TenantContext) {
    const rows = await this.db.selectFrom('units_of_measure').selectAll().where('tenant_id', '=', ctx.tenantId).orderBy('code').execute();
    return { data: rows.map(unitDto) };
  }

  async createUnit(trx: Db, ctx: TenantContext, input: CreateUnitInput): Promise<MutationResult<ReturnType<typeof unitDto>>> {
    const dup = await trx.selectFrom('units_of_measure').select('id').where('tenant_id', '=', ctx.tenantId).where('code', '=', input.code).executeTakeFirst();
    if (dup) throw new DomainError('ALREADY_EXISTS', 'Mã đơn vị đã tồn tại', { code: input.code });
    const row = await trx
      .insertInto('units_of_measure')
      .values({
        id: uuidv7(),
        tenant_id: ctx.tenantId,
        code: input.code,
        name: input.name,
        dimension: input.dimension,
        factor_to_dimension_base: input.factorToDimensionBase,
        allows_fraction: input.allowsFraction,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeAudit(trx, ctx, { action: 'unit.created', resourceType: 'unit', resourceId: row.id, changes: { after: unitDto(row) } });
    return { status: 201, body: unitDto(row), resourceType: 'unit', resourceId: row.id };
  }

  async findUnit(db: Db, tenantId: string, ref: string): Promise<UnitRow | undefined> {
    let q = db.selectFrom('units_of_measure').selectAll().where('tenant_id', '=', tenantId).where('status', '=', 'ACTIVE');
    q = isUuid(ref) ? q.where('id', '=', ref.toLowerCase()) : q.where('code', '=', ref);
    return q.executeTakeFirst();
  }

  async requireUnit(db: Db, tenantId: string, ref: string): Promise<UnitRow> {
    const u = await this.findUnit(db, tenantId, ref);
    if (!u) throw new DomainError('UNIT_NOT_FOUND', 'Không tìm thấy đơn vị ' + ref, { unit: ref });
    return u;
  }

  // ---------- Items ----------
  async createItem(trx: Db, ctx: TenantContext, input: CreateItemInput): Promise<MutationResult<ItemDto>> {
    assertSupportedTracking(input.trackingType);
    const dup = await trx.selectFrom('inventory_items').select('id').where('tenant_id', '=', ctx.tenantId).where('sku', '=', input.sku).executeTakeFirst();
    if (dup) throw new DomainError('ALREADY_EXISTS', 'SKU đã tồn tại trong tenant', { sku: input.sku, itemId: dup.id });
    const base = await this.requireUnit(trx, ctx.tenantId, input.baseUnit);
    assertSerialBaseUnit(input.trackingType, base);
    const id = uuidv7();
    await trx
      .insertInto('inventory_items')
      .values({
        id,
        tenant_id: ctx.tenantId,
        sku: input.sku,
        name: input.name,
        description: input.description ?? null,
        base_unit_id: base.id,
        tracking_type: input.trackingType,
        serial_uniqueness_scope: input.serialUniquenessScope,
        allocation_strategy: input.allocationStrategy,
        require_expiry_date: input.requireExpiryDate,
        default_shelf_life_days: input.defaultShelfLifeDays ?? null,
        low_stock_threshold: input.lowStockThreshold ?? null,
        metadata: JSON.stringify(input.metadata ?? {}),
        created_by: actorOf(ctx),
      })
      .execute();
    const seen = new Set<string>();
    for (const c of input.unitConversions ?? []) {
      const unit = await this.requireUnit(trx, ctx.tenantId, c.unit);
      if (unit.id === base.id) throw new DomainError('VALIDATION_FAILED', 'Không cần quy đổi cho đơn vị cơ sở', { unit: c.unit });
      if (seen.has(unit.id)) throw new DomainError('VALIDATION_FAILED', 'Trùng quy đổi đơn vị', { unit: c.unit });
      seen.add(unit.id);
      await trx
        .insertInto('item_unit_conversions')
        .values({ id: uuidv7(), tenant_id: ctx.tenantId, item_id: id, unit_id: unit.id, factor_to_base: c.factorToBase, created_by: actorOf(ctx) })
        .execute();
    }
    if (input.externalProductId) await this.insertMapping(trx, ctx, id, input.externalProductId, undefined);
    const dto = await this.loadItem(trx, ctx, id);
    await writeOutbox(trx, {
      tenantId: ctx.tenantId,
      type: 'inventory.item.created',
      aggregateType: 'item',
      aggregateId: id,
      data: { itemId: id, sku: dto.sku, name: dto.name, trackingType: dto.trackingType, baseUnit: dto.baseUnit.code },
      correlationId: ctx.requestId,
    });
    await writeAudit(trx, ctx, { action: 'item.created', resourceType: 'item', resourceId: id, changes: { after: dto } });
    return { status: 201, body: dto, resourceType: 'item', resourceId: id };
  }

  private async mappingsFor(db: Db, ctx: TenantContext, itemIds: string[]): Promise<Map<string, MappingDto[]>> {
    const out = new Map<string, MappingDto[]>();
    if (!itemIds.length) return out;
    // chỉ mapping của chính app gọi (SECURITY_DESIGN §3)
    const rows = await db
      .selectFrom('external_product_mappings as m')
      .leftJoin('units_of_measure as u', (j) => j.onRef('u.id', '=', 'm.default_unit_id').onRef('u.tenant_id', '=', 'm.tenant_id'))
      .select(['m.id', 'm.item_id', 'm.external_product_id', 'm.status', 'u.code as unit_code'])
      .where('m.tenant_id', '=', ctx.tenantId)
      .where('m.application_id', '=', ctx.applicationId)
      .where('m.status', '=', 'ACTIVE')
      .where('m.item_id', 'in', itemIds)
      .orderBy('m.id')
      .execute();
    for (const r of rows) {
      const list = out.get(r.item_id) ?? [];
      list.push({ id: r.id, applicationCode: ctx.applicationCode, externalProductId: r.external_product_id, defaultUnit: r.unit_code ?? null, status: r.status });
      out.set(r.item_id, list);
    }
    return out;
  }

  private async toDtos(db: Db, ctx: TenantContext, items: ItemRow[]): Promise<ItemDto[]> {
    if (!items.length) return [];
    const ids = items.map((i) => i.id);
    const units = await db.selectFrom('units_of_measure').select(['id', 'code']).where('tenant_id', '=', ctx.tenantId).execute();
    const unitCode = new Map(units.map((u) => [u.id, u.code]));
    const convs = await db
      .selectFrom('item_unit_conversions')
      .select(['id', 'item_id', 'unit_id', 'factor_to_base'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('item_id', 'in', ids)
      .where('status', '=', 'ACTIVE')
      .orderBy('id')
      .execute();
    const mappings = await this.mappingsFor(db, ctx, ids);
    return items.map((i) => ({
      id: i.id,
      sku: i.sku,
      name: i.name,
      description: i.description,
      trackingType: i.tracking_type,
      serialUniquenessScope: i.serial_uniqueness_scope,
      allocationStrategy: i.allocation_strategy,
      requireExpiryDate: i.require_expiry_date,
      defaultShelfLifeDays: i.default_shelf_life_days,
      baseUnit: { id: i.base_unit_id, code: unitCode.get(i.base_unit_id) ?? '' },
      lowStockThreshold: nn(i.low_stock_threshold),
      status: i.status,
      metadata: i.metadata,
      version: i.version,
      createdAt: i.created_at.toISOString(),
      updatedAt: i.updated_at.toISOString(),
      unitConversions: convs
        .filter((c) => c.item_id === i.id)
        .map((c) => ({ id: c.id, unit: { id: c.unit_id, code: unitCode.get(c.unit_id) ?? '' }, factorToBase: n(c.factor_to_base) })),
      mappings: mappings.get(i.id) ?? [],
    }));
  }

  async loadItem(db: Db, ctx: TenantContext, id: string): Promise<ItemDto> {
    const item = await db.selectFrom('inventory_items').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', '=', requireUuid(id, 'item')).executeTakeFirst();
    if (!item) throw new DomainError('NOT_FOUND', 'Không tìm thấy item');
    return (await this.toDtos(db, ctx, [item]))[0]!;
  }

  getItem(ctx: TenantContext, id: string): Promise<ItemDto> {
    return this.loadItem(this.db, ctx, id);
  }

  async listItems(ctx: TenantContext, q: { limit: number; cursor?: string; sku?: string; q?: string; externalProductId?: string; status?: string }): Promise<Page<ItemDto>> {
    const cursor = decodeCursor(q.cursor);
    let query = this.db.selectFrom('inventory_items as i').selectAll('i').where('i.tenant_id', '=', ctx.tenantId);
    if (q.sku) query = query.where('i.sku', '=', q.sku);
    if (q.status) query = query.where('i.status', '=', q.status);
    if (q.q) {
      const like = '%' + q.q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
      query = query.where((eb) => eb.or([eb('i.name', 'ilike', like), eb('i.sku', 'ilike', like)]));
    }
    if (q.externalProductId) {
      query = query.where((eb) =>
        eb.exists(
          eb
            .selectFrom('external_product_mappings as m')
            .select('m.id')
            .whereRef('m.item_id', '=', 'i.id')
            .whereRef('m.tenant_id', '=', 'i.tenant_id')
            .where('m.application_id', '=', ctx.applicationId)
            .where('m.status', '=', 'ACTIVE')
            .where('m.external_product_id', '=', q.externalProductId!),
        ),
      );
    }
    if (cursor) query = query.where('i.id', '>', cursor);
    const rows = await query.orderBy('i.id').limit(q.limit + 1).execute();
    const page = toPage(rows, q.limit, (r) => r.id, (r) => r);
    return { data: await this.toDtos(this.db, ctx, page.data), page: page.page };
  }

  private async lockItem(trx: Db, ctx: TenantContext, id: string): Promise<ItemRow> {
    const item = await trx
      .selectFrom('inventory_items')
      .selectAll()
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', requireUuid(id, 'item'))
      .forUpdate()
      .executeTakeFirst();
    if (!item) throw new DomainError('NOT_FOUND', 'Không tìm thấy item');
    return item;
  }

  private async hasMovements(trx: Db, ctx: TenantContext, itemId: string): Promise<boolean> {
    const r = await trx.selectFrom('stock_movements').select('id').where('tenant_id', '=', ctx.tenantId).where('item_id', '=', itemId).limit(1).executeTakeFirst();
    return r !== undefined;
  }

  async updateItem(trx: Db, ctx: TenantContext, id: string, input: UpdateItemInput): Promise<MutationResult<ItemDto>> {
    const item = await this.lockItem(trx, ctx, id);
    if (item.version !== input.version) throw new DomainError('VERSION_CONFLICT', 'Item đã bị thay đổi bởi request khác', { currentVersion: item.version });
    const before = (await this.toDtos(trx, ctx, [item]))[0]!;
    const changingTracking = input.trackingType !== undefined && input.trackingType !== item.tracking_type;
    let baseUnitId: string | undefined;
    if (input.baseUnit !== undefined) {
      baseUnitId = (await this.requireUnit(trx, ctx.tenantId, input.baseUnit)).id;
      if (baseUnitId === item.base_unit_id) baseUnitId = undefined;
    }
    if (changingTracking || baseUnitId) {
      // I-01: tracking type và đơn vị cơ sở bất biến khi item đã có biến động kho
      if (await this.hasMovements(trx, ctx, item.id)) {
        throw new DomainError(changingTracking ? 'TRACKING_TYPE_LOCKED' : 'BASE_UNIT_LOCKED', 'Item đã có biến động kho: không đổi được ' + (changingTracking ? 'trackingType' : 'baseUnit'));
      }
      if (changingTracking) assertSupportedTracking(input.trackingType!);
      const finalBase = baseUnitId
        ? await trx.selectFrom('units_of_measure').select(['code', 'allows_fraction']).where('tenant_id', '=', ctx.tenantId).where('id', '=', baseUnitId).executeTakeFirstOrThrow()
        : await trx.selectFrom('units_of_measure').select(['code', 'allows_fraction']).where('tenant_id', '=', ctx.tenantId).where('id', '=', item.base_unit_id).executeTakeFirstOrThrow();
      assertSerialBaseUnit(changingTracking ? input.trackingType! : item.tracking_type, finalBase);
    }
    await trx
      .updateTable('inventory_items')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(changingTracking ? { tracking_type: input.trackingType! } : {}),
        ...(baseUnitId ? { base_unit_id: baseUnitId } : {}),
        ...(input.allocationStrategy !== undefined ? { allocation_strategy: input.allocationStrategy } : {}),
        ...(input.requireExpiryDate !== undefined ? { require_expiry_date: input.requireExpiryDate } : {}),
        ...(input.defaultShelfLifeDays !== undefined ? { default_shelf_life_days: input.defaultShelfLifeDays } : {}),
        ...(input.lowStockThreshold !== undefined ? { low_stock_threshold: input.lowStockThreshold } : {}),
        ...(input.metadata !== undefined ? { metadata: JSON.stringify(input.metadata) } : {}),
        version: sql`version + 1`,
      })
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', item.id)
      .execute();
    const after = await this.loadItem(trx, ctx, item.id);
    await writeAudit(trx, ctx, { action: 'item.updated', resourceType: 'item', resourceId: item.id, changes: { before, after } });
    return { status: 200, body: after, resourceType: 'item', resourceId: item.id };
  }

  private async insertMapping(trx: Db, ctx: TenantContext, itemId: string, externalProductId: string, defaultUnit: string | undefined): Promise<string> {
    const existing = await trx
      .selectFrom('external_product_mappings')
      .select(['id', 'item_id'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId)
      .where('external_product_id', '=', externalProductId)
      .where('status', '=', 'ACTIVE')
      .executeTakeFirst();
    if (existing) {
      if (existing.item_id === itemId) throw new DomainError('ALREADY_EXISTS', 'Mapping đã tồn tại', { mappingId: existing.id });
      throw new DomainError('MAPPING_IN_USE', 'externalProductId đã được map tới item khác', { externalProductId, itemId: existing.item_id });
    }
    const unitId = defaultUnit ? (await this.requireUnit(trx, ctx.tenantId, defaultUnit)).id : null;
    const id = uuidv7();
    await trx
      .insertInto('external_product_mappings')
      .values({
        id,
        tenant_id: ctx.tenantId,
        application_id: ctx.applicationId,
        external_product_id: externalProductId,
        item_id: itemId,
        default_unit_id: unitId,
        metadata: '{}',
        created_by: actorOf(ctx),
      })
      .execute();
    await writeAudit(trx, ctx, { action: 'mapping.created', resourceType: 'item_mapping', resourceId: id, changes: { itemId, externalProductId, defaultUnit: defaultUnit ?? null } });
    return id;
  }

  async addMapping(trx: Db, ctx: TenantContext, itemId: string, input: { externalProductId: string; defaultUnit?: string }): Promise<MutationResult<ItemDto>> {
    const item = await this.lockItem(trx, ctx, itemId);
    const mappingId = await this.insertMapping(trx, ctx, item.id, input.externalProductId, input.defaultUnit);
    return { status: 201, body: await this.loadItem(trx, ctx, item.id), resourceType: 'item_mapping', resourceId: mappingId };
  }

  async removeMapping(trx: Db, ctx: TenantContext, itemId: string, mappingId: string): Promise<MutationResult<ItemDto>> {
    const item = await this.lockItem(trx, ctx, itemId);
    const r = await trx
      .updateTable('external_product_mappings')
      .set({ status: 'INACTIVE' })
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId) // chỉ xóa được mapping của chính app
      .where('item_id', '=', item.id)
      .where('id', '=', requireUuid(mappingId, 'mapping'))
      .where('status', '=', 'ACTIVE')
      .returning('id')
      .executeTakeFirst();
    if (!r) throw new DomainError('NOT_FOUND', 'Không tìm thấy mapping');
    await writeAudit(trx, ctx, { action: 'mapping.deactivated', resourceType: 'item_mapping', resourceId: r.id, changes: { itemId: item.id } });
    return { status: 200, body: await this.loadItem(trx, ctx, item.id), resourceType: 'item_mapping', resourceId: r.id };
  }

  async addConversion(trx: Db, ctx: TenantContext, itemId: string, input: { unit: string; factorToBase: string }): Promise<MutationResult<ItemDto>> {
    const item = await this.lockItem(trx, ctx, itemId);
    const unit = await this.requireUnit(trx, ctx.tenantId, input.unit);
    if (unit.id === item.base_unit_id) throw new DomainError('VALIDATION_FAILED', 'Không cần quy đổi cho đơn vị cơ sở');
    const dup = await trx
      .selectFrom('item_unit_conversions')
      .select('id')
      .where('tenant_id', '=', ctx.tenantId)
      .where('item_id', '=', item.id)
      .where('unit_id', '=', unit.id)
      .where('status', '=', 'ACTIVE')
      .executeTakeFirst();
    if (dup) throw new DomainError('ALREADY_EXISTS', 'Item đã có quy đổi cho đơn vị này', { conversionId: dup.id });
    const id = uuidv7();
    await trx
      .insertInto('item_unit_conversions')
      .values({ id, tenant_id: ctx.tenantId, item_id: item.id, unit_id: unit.id, factor_to_base: input.factorToBase, created_by: actorOf(ctx) })
      .execute();
    await writeAudit(trx, ctx, { action: 'unit_conversion.created', resourceType: 'item', resourceId: item.id, changes: { unit: unit.code, factorToBase: input.factorToBase } });
    return { status: 201, body: await this.loadItem(trx, ctx, item.id), resourceType: 'item_unit_conversion', resourceId: id };
  }

  async setWarehouseSetting(trx: Db, ctx: TenantContext, itemId: string, warehouseId: string, input: { lowStockThreshold: string | null }) {
    const item = await this.lockItem(trx, ctx, itemId);
    await this.access.assert(trx, ctx, [warehouseId], 'WRITE');
    const wid = warehouseId.toLowerCase();
    await trx
      .insertInto('item_warehouse_settings')
      .values({ tenant_id: ctx.tenantId, item_id: item.id, warehouse_id: wid, low_stock_threshold: input.lowStockThreshold, updated_by: actorOf(ctx) })
      .onConflict((oc) => oc.columns(['tenant_id', 'item_id', 'warehouse_id']).doUpdateSet({ low_stock_threshold: input.lowStockThreshold, updated_at: new Date(), updated_by: actorOf(ctx) }))
      .execute();
    await writeAudit(trx, ctx, { action: 'item_warehouse_setting.updated', resourceType: 'item', resourceId: item.id, changes: { warehouseId: wid, ...input } });
    const body = { itemId: item.id, warehouseId: wid, lowStockThreshold: nn(input.lowStockThreshold) };
    return { status: 200, body, resourceType: 'item', resourceId: item.id };
  }
}
