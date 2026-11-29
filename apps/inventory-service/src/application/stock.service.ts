import { Inject, Injectable } from '@nestjs/common';
import type { BatchInput, StockAdjustmentInput, StockExportInput, StockImportInput, StockTransferInput } from '@inventory-platform/contracts';
import {
  assertBatchMetadataMatches,
  assertNoDuplicateSerials,
  assertSerialLine,
  DomainError,
  localDate,
  resolveNewBatchDates,
  resolveConversionFactor,
  toBaseQuantity,
  type UnitInfo,
} from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { isUuid, uuidv7 } from '../shared/ids.js';
import { DB } from '../shared/tokens.js';
import { PostingService, type PostingResponse, type ResolvedLine } from './posting.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

export interface LineInput {
  itemId?: string;
  externalProductId?: string;
  quantity: string;
  unit?: string;
  unitCost?: string;
  note?: string;
  direction?: 'IN' | 'OUT';
  batch?: BatchInput;
  batchId?: string;
  allocations?: { batchId: string; quantity: string }[];
  serials?: string[];
  serialStatus?: 'LOST' | 'DAMAGED';
  /** P2-07: location của dòng nhập/xuất/điều chỉnh/giữ hàng. */
  locationId?: string;
  /** Chuyển kho: location nguồn/đích. */
  sourceLocationId?: string;
  targetLocationId?: string;
}

export interface ResolveOptions {
  /** Thời điểm nghiệp vụ (ngày nhận lô, hạn mặc định). */
  occurredAt?: string | null;
  supplierId?: string | null;
  /** Dòng xuất của item theo lô bắt buộc chỉ định lô (điều chỉnh). */
  requireExplicitBatch?: boolean;
}

const SUPPORTED_TRACKING = new Set(['QUANTITY', 'BATCH', 'SERIAL', 'BATCH_SERIAL']);
const BATCH_TRACKED = new Set(['BATCH', 'BATCH_SERIAL']);
const SERIAL_TRACKED = new Set(['SERIAL', 'BATCH_SERIAL']);

export interface ItemRefResolution {
  itemId: string;
  externalProductId: string | null;
}

function withLine(e: unknown, lineNo: number): never {
  if (e instanceof DomainError) {
    const details = e.details && typeof e.details === 'object' ? e.details : {};
    throw new DomainError(e.code, e.message, { ...details, lineNo });
  }
  throw e;
}

@Injectable()
export class StockService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
    private readonly posting: PostingService,
  ) {}

  /** itemId | externalProductId (mapping của app gọi). Cả hai mà không khớp → ITEM_REFERENCE_CONFLICT. */
  async resolveItemRefs(db: Db, ctx: TenantContext, refs: { itemId?: string; externalProductId?: string }[]): Promise<ItemRefResolution[]> {
    const extIds = [...new Set(refs.map((r) => r.externalProductId).filter((x): x is string => Boolean(x)))];
    const mappings = extIds.length
      ? await db
          .selectFrom('external_product_mappings')
          .select(['external_product_id', 'item_id'])
          .where('tenant_id', '=', ctx.tenantId)
          .where('application_id', '=', ctx.applicationId)
          .where('status', '=', 'ACTIVE')
          .where('external_product_id', 'in', extIds)
          .execute()
      : [];
    const byExt = new Map(mappings.map((m) => [m.external_product_id, m.item_id]));
    return refs.map((r, i) => {
      let itemId = r.itemId?.toLowerCase();
      if (r.externalProductId) {
        const mapped = byExt.get(r.externalProductId);
        if (!mapped) throw new DomainError('NOT_FOUND', 'Không có mapping cho externalProductId', { lineNo: i + 1, externalProductId: r.externalProductId });
        if (itemId && itemId !== mapped) throw new DomainError('ITEM_REFERENCE_CONFLICT', 'itemId và externalProductId trỏ tới hai item khác nhau', { lineNo: i + 1 });
        itemId = mapped;
      }
      if (!itemId || !isUuid(itemId)) throw new DomainError('NOT_FOUND', 'Không tìm thấy item', { lineNo: i + 1 });
      return { itemId, externalProductId: r.externalProductId ?? null };
    });
  }

  async resolveLines(trx: Db, ctx: TenantContext, lines: LineInput[], mode: 'IN' | 'OUT' | 'BOTH', opts: ResolveOptions = {}): Promise<ResolvedLine[]> {
    const refs = await this.resolveItemRefs(trx, ctx, lines);
    const itemIds = [...new Set(refs.map((r) => r.itemId))];
    const items = await trx.selectFrom('inventory_items').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', 'in', itemIds).execute();
    const itemById = new Map(items.map((i) => [i.id, i]));
    const units = await trx.selectFrom('units_of_measure').selectAll().where('tenant_id', '=', ctx.tenantId).execute();
    const unitById = new Map(units.map((u) => [u.id, u]));
    const unitByCode = new Map(units.filter((u) => u.status === 'ACTIVE').map((u) => [u.code, u]));
    const convs = await trx
      .selectFrom('item_unit_conversions')
      .select(['item_id', 'unit_id', 'factor_to_base'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('item_id', 'in', itemIds)
      .where('status', '=', 'ACTIVE')
      .execute();
    const extIds = refs.map((r) => r.externalProductId).filter((x): x is string => Boolean(x));
    const defaults = extIds.length
      ? await trx
          .selectFrom('external_product_mappings')
          .select(['external_product_id', 'default_unit_id'])
          .where('tenant_id', '=', ctx.tenantId)
          .where('application_id', '=', ctx.applicationId)
          .where('status', '=', 'ACTIVE')
          .where('external_product_id', 'in', extIds)
          .execute()
      : [];
    const defaultUnit = new Map(defaults.map((d) => [d.external_product_id, d.default_unit_id]));
    const info = (u: (typeof units)[number]): UnitInfo => ({
      id: u.id,
      code: u.code,
      dimension: u.dimension as UnitInfo['dimension'],
      factorToDimensionBase: u.factor_to_dimension_base,
      allowsFraction: u.allows_fraction,
    });

    const resolved = lines.map((line, i) => {
      const lineNo = i + 1;
      const ref = refs[i]!;
      const item = itemById.get(ref.itemId);
      if (!item) throw new DomainError('NOT_FOUND', 'Không tìm thấy item', { lineNo, itemId: ref.itemId });
      if (item.status === 'ARCHIVED' || (mode === 'IN' && item.status !== 'ACTIVE')) {
        throw new DomainError('ITEM_NOT_ACTIVE', 'Item không ở trạng thái cho phép', { lineNo, itemId: item.id, status: item.status });
      }
      if (!SUPPORTED_TRACKING.has(item.tracking_type)) {
        throw new DomainError('TRACKING_TYPE_NOT_SUPPORTED', 'Chưa hỗ trợ trackingType ' + item.tracking_type, { lineNo, trackingType: item.tracking_type });
      }
      const hasBatchFields = line.batch !== undefined || line.batchId !== undefined || line.allocations !== undefined;
      const isBatch = BATCH_TRACKED.has(item.tracking_type);
      if (!isBatch && hasBatchFields) {
        throw new DomainError('TRACKING_TYPE_MISMATCH', 'Item không quản lý theo lô: bỏ batch/batchId/allocations', { lineNo, itemId: item.id });
      }
      const isSerial = SERIAL_TRACKED.has(item.tracking_type);
      if (!isSerial && (line.serials !== undefined || line.serialStatus !== undefined)) {
        throw new DomainError('TRACKING_TYPE_MISMATCH', 'Item không quản lý theo serial: bỏ serials/serialStatus', { lineNo, itemId: item.id });
      }
      const inbound = mode === 'IN' || (mode === 'BOTH' && line.direction === 'IN');
      const outbound = mode === 'OUT' || (mode === 'BOTH' && line.direction === 'OUT');
      const sourceLocationId = (line.sourceLocationId ?? (outbound ? line.locationId : undefined))?.toLowerCase() ?? null;
      const targetLocationId = (line.targetLocationId ?? (inbound ? line.locationId : undefined))?.toLowerCase() ?? null;
      if (isBatch) {
        if (inbound && !line.batch && !line.batchId) throw new DomainError('BATCH_REQUIRED', 'Item theo lô: dòng nhập cần batch hoặc batchId', { lineNo, itemId: item.id });
        // BATCH_SERIAL: serial đã chỉ ra lô, không cần batchId/allocations
        if (!inbound && opts.requireExplicitBatch && item.tracking_type === 'BATCH' && !line.batchId && !line.allocations) {
          throw new DomainError('BATCH_REQUIRED', 'Item theo lô: dòng điều chỉnh giảm cần batchId hoặc allocations', { lineNo, itemId: item.id });
        }
      }
      const base = unitById.get(item.base_unit_id)!;
      let unit = base;
      if (line.unit) {
        const u = isUuid(line.unit) ? unitById.get(line.unit.toLowerCase()) : unitByCode.get(line.unit);
        if (!u) throw new DomainError('UNIT_NOT_FOUND', 'Không tìm thấy đơn vị ' + line.unit, { lineNo, unit: line.unit });
        unit = u;
      } else if (ref.externalProductId && defaultUnit.get(ref.externalProductId)) {
        unit = unitById.get(defaultUnit.get(ref.externalProductId)!)!;
      }
      try {
        const factor = resolveConversionFactor(
          info(unit),
          info(base),
          convs.filter((c) => c.item_id === item.id).map((c) => ({ unitId: c.unit_id, factorToBase: c.factor_to_base })),
        );
        const quantity = toBaseQuantity(line.quantity, factor, info(base));
        if (isSerial) assertSerialLine(lineNo, quantity, line.serials);
        const allocations =
          isBatch && !inbound
            ? line.allocations
              ? line.allocations.map((a) => ({ batchId: a.batchId.toLowerCase(), quantity: toBaseQuantity(a.quantity, factor, info(base)) }))
              : line.batchId
                ? [{ batchId: line.batchId.toLowerCase(), quantity }]
                : null
            : null;
        return {
          lineNo,
          itemId: item.id,
          externalProductId: ref.externalProductId,
          quantity,
          inputQuantity: line.quantity,
          inputUnitId: unit.id,
          conversionFactor: factor,
          unitCost: line.unitCost ?? null,
          direction: line.direction,
          note: line.note ?? null,
          trackingType: item.tracking_type,
          allocationStrategy: item.allocation_strategy,
          batchId: null as string | null,
          allocations,
          serials: isSerial ? line.serials! : null,
          serialStatus: isSerial ? (line.serialStatus ?? null) : null,
          serialScope: item.serial_uniqueness_scope,
          sourceLocationId,
          targetLocationId,
        } satisfies ResolvedLine;
      } catch (e) {
        return withLine(e, lineNo);
      }
    });

    assertNoDuplicateSerials(
      resolved.filter((r) => r.serials).map((r) => ({ lineNo: r.lineNo, itemId: r.itemId, scope: r.serialScope === 'TENANT' ? 'TENANT' : 'ITEM', serials: r.serials! })),
    );

    // lô cho dòng nhập: tạo mới hoặc khớp lô đã có (BR-04/05/06/15)
    const needBatch = resolved.filter((r, i) => BATCH_TRACKED.has(r.trackingType) && (mode === 'IN' || (mode === 'BOTH' && lines[i]!.direction === 'IN')));
    if (needBatch.length) {
      const tenant = await trx.selectFrom('tenants').select('timezone').where('id', '=', ctx.tenantId).executeTakeFirstOrThrow();
      const receivedAt = opts.occurredAt ? new Date(opts.occurredAt) : new Date();
      const receivedOn = localDate(receivedAt, tenant.timezone);
      for (const r of needBatch) {
        try {
          r.batchId = await this.inboundBatch(trx, ctx, itemById.get(r.itemId)!, lines[r.lineNo - 1]!, receivedAt, receivedOn, opts.supplierId ?? null);
        } catch (e) {
          withLine(e, r.lineNo);
        }
      }
    }
    return resolved;
  }

  private async inboundBatch(
    trx: Db,
    ctx: TenantContext,
    item: { id: string; require_expiry_date: boolean; default_shelf_life_days: number | null },
    line: LineInput,
    receivedAt: Date,
    receivedOn: string,
    supplierId: string | null,
  ): Promise<string> {
    const t = ctx.tenantId;
    const select = () => trx.selectFrom('inventory_batches').select(['id', 'batch_number', 'manufactured_on', 'expires_on', 'status']).where('tenant_id', '=', t).where('item_id', '=', item.id);
    let existing = line.batchId
      ? await select().where('id', '=', line.batchId.toLowerCase()).executeTakeFirst()
      : await select().where('batch_number', '=', line.batch!.batchNumber).executeTakeFirst();
    if (!existing && line.batchId) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô của item', { batchId: line.batchId });
    if (!existing) {
      const b = line.batch!;
      const dates = resolveNewBatchDates(b, { requireExpiryDate: item.require_expiry_date, defaultShelfLifeDays: item.default_shelf_life_days }, receivedOn);
      const created = await trx
        .insertInto('inventory_batches')
        .values({
          id: uuidv7(),
          tenant_id: t,
          item_id: item.id,
          batch_number: b.batchNumber,
          manufactured_on: dates.manufacturedOn,
          expires_on: dates.expiresOn,
          supplier_id: supplierId,
          first_received_at: receivedAt,
          metadata: JSON.stringify(b.metadata ?? {}),
          created_by: actorOf(ctx),
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'item_id', 'batch_number']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (created) return created.id;
      // request song song vừa tạo cùng batchNumber → so khớp như lô đã có
      existing = await select().where('batch_number', '=', b.batchNumber).executeTakeFirstOrThrow();
    }
    if (line.batch) {
      assertBatchMetadataMatches({ batchNumber: existing.batch_number, manufacturedOn: existing.manufactured_on, expiresOn: existing.expires_on }, line.batch);
    }
    if (existing.status === 'RECALLED' || existing.status === 'CLOSED') {
      throw new DomainError('BATCH_NOT_AVAILABLE', 'Lô ' + existing.batch_number + ' đang ở trạng thái ' + existing.status + ', không nhận thêm', { batchId: existing.id, status: existing.status });
    }
    return existing.id;
  }

  private async supplierId(trx: Db, ctx: TenantContext, code: string | undefined): Promise<string | null> {
    if (!code) return null;
    await trx
      .insertInto('suppliers')
      .values({ id: uuidv7(), tenant_id: ctx.tenantId, code, name: code })
      .onConflict((oc) => oc.columns(['tenant_id', 'code']).doNothing())
      .execute();
    const s = await trx.selectFrom('suppliers').select('id').where('tenant_id', '=', ctx.tenantId).where('code', '=', code).executeTakeFirstOrThrow();
    return s.id;
  }

  private common(input: { reasonCode?: string; externalRef?: { type: string; id: string }; occurredAt?: string; note?: string; metadata?: Record<string, unknown> }) {
    return {
      reasonCode: input.reasonCode ?? null,
      externalRef: input.externalRef ?? null,
      occurredAt: input.occurredAt ?? null,
      note: input.note ?? null,
      metadata: input.metadata ?? null,
    };
  }

  async importStock(trx: Db, ctx: TenantContext, input: StockImportInput): Promise<MutationResult<PostingResponse>> {
    await this.access.assert(trx, ctx, [input.warehouseId], 'WRITE');
    const supplierId = await this.supplierId(trx, ctx, input.supplierCode);
    const lines = await this.resolveLines(trx, ctx, input.lines, 'IN', { occurredAt: input.occurredAt, supplierId });
    return this.posting.post(trx, ctx, { documentType: input.type, targetWarehouseId: input.warehouseId.toLowerCase(), supplierId, ...this.common(input) }, lines);
  }

  async exportStock(trx: Db, ctx: TenantContext, input: StockExportInput): Promise<MutationResult<PostingResponse>> {
    await this.access.assert(trx, ctx, [input.warehouseId], 'WRITE');
    const lines = await this.resolveLines(trx, ctx, input.lines, 'OUT');
    return this.posting.post(trx, ctx, { documentType: input.type, sourceWarehouseId: input.warehouseId.toLowerCase(), ...this.common(input) }, lines);
  }

  async transfer(trx: Db, ctx: TenantContext, input: StockTransferInput): Promise<MutationResult<PostingResponse>> {
    // quyền ghi trên CẢ kho nguồn và kho đích
    await this.access.assert(trx, ctx, [input.sourceWarehouseId, input.targetWarehouseId], 'WRITE');
    const lines = await this.resolveLines(trx, ctx, input.lines, 'BOTH');
    return this.posting.post(
      trx,
      ctx,
      { documentType: 'TRANSFER', sourceWarehouseId: input.sourceWarehouseId.toLowerCase(), targetWarehouseId: input.targetWarehouseId.toLowerCase(), ...this.common(input) },
      lines,
    );
  }

  async adjust(trx: Db, ctx: TenantContext, input: StockAdjustmentInput): Promise<MutationResult<PostingResponse>> {
    await this.access.assert(trx, ctx, [input.warehouseId], 'WRITE');
    const lines = await this.resolveLines(trx, ctx, input.lines, 'BOTH', { occurredAt: input.occurredAt, requireExplicitBatch: true });
    return this.posting.post(trx, ctx, { documentType: 'ADJUSTMENT', targetWarehouseId: input.warehouseId.toLowerCase(), ...this.common(input) }, lines);
  }
}
