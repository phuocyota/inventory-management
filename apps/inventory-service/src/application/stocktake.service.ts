import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { CancelStocktakeInput, CompleteStocktakeInput, CreateStocktakeInput, StocktakeCountsInput, StocktakeStatus } from '@inventory-platform/contracts';
import {
  assertNoDuplicateSerials,
  assertSerialLine,
  assertStocktakeTransition,
  DomainError,
  fmt,
  keyInScope,
  planSerialCountAdjustment,
  qty,
  quantityAdjustment,
  scopesOverlap,
  type SerialConflict,
  type SerialState,
  type SerialStatus,
} from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { StocktakeLinesTable, StocktakesTable } from '../db/types.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { writeOutbox } from '../infrastructure/outbox.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage, uuidv7 } from '../shared/ids.js';
import { n, nn } from '../shared/numbers.js';
import { DB } from '../shared/tokens.js';
import { PostingService, stocktakeScopeOf, type PostingResponse, type ResolvedLine } from './posting.service.js';
import { StockService } from './stock.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

type StocktakeRow = Selectable<StocktakesTable>;
type LineRow = Selectable<StocktakeLinesTable>;

const BATCH_TRACKED = new Set(['BATCH', 'BATCH_SERIAL']);
const SERIAL_TRACKED = new Set(['SERIAL', 'BATCH_SERIAL']);
const OPEN: StocktakeStatus[] = ['COUNTING', 'SUBMITTED'];
const EMPTY_PAGE = { nextCursor: null, hasMore: false };

function chunks<T>(rows: T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
const keyOf = (locationId: string | null, itemId: string, batchId: string | null) => (locationId ?? '-') + '|' + itemId + '|' + (batchId ?? '-');

export interface StocktakeLineDto {
  id: string;
  lineNo: number;
  itemId: string;
  sku: string;
  locationId: string | null;
  batchId: string | null;
  fromSnapshot: boolean;
  systemQuantity: string;
  countedQuantity: string | null;
  difference: string | null;
  countedBy: string | null;
  countedAt: string | null;
  note: string | null;
  /** Item SERIAL/BATCH_SERIAL: kết quả theo serial. */
  serials?: { found: string[]; missing: string[]; unexpected: string[] };
}

export interface StocktakeDto {
  id: string;
  stocktakeNo: string;
  warehouseId: string;
  scopeType: string;
  scope: { locationIds?: string[]; itemIds?: string[]; batchIds?: string[] };
  freezeMode: string;
  status: StocktakeStatus;
  snapshotAt: string | null;
  snapshotSeq: string | null;
  adjustmentDocumentId: string | null;
  cancelledReason: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  submittedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  version: number;
  summary: { lineCount: number; countedLines: number; uncountedLines: number; differenceLines: number };
  lines?: StocktakeLineDto[];
}

export interface CompleteResponse {
  stocktake: StocktakeDto;
  /** null khi không có chênh lệch (không sinh chứng từ). */
  document: PostingResponse['document'] | null;
  movements: PostingResponse['movements'];
}

/**
 * P2-08 kiểm kê (DATABASE_DESIGN §5): DRAFT → COUNTING (snapshot) → SUBMITTED → COMPLETED (STOCKTAKE_ADJUSTMENT) | CANCELLED.
 * - Chênh lệch = counted − system_at_snapshot, áp lên số dư hiện tại (movement sau snapshot được giữ nguyên).
 * - freeze BLOCK_MOVEMENTS: PostingService.checkFreeze từ chối chân ghi sổ vào phạm vi (STOCKTAKE_IN_PROGRESS).
 * - Quyền: scope stocktake:write + quyền kho STOCKTAKE cho mutation; đọc cần READ. Kiểm kê thuộc kho, không thuộc app.
 * - Khóa: hàng stocktakes FOR UPDATE trước; start khóa thêm kho FOR UPDATE (chờ posting đang chạy, chặn posting mới tới khi commit)
 *   ⇒ snapshot nhất quán và hai start trên cùng kho tuần tự (kiểm chồng phạm vi không race).
 */
@Injectable()
export class StocktakeService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: WarehouseAccessService,
    private readonly stock: StockService,
    private readonly posting: PostingService,
  ) {}

  async create(trx: Db, ctx: TenantContext, input: CreateStocktakeInput): Promise<MutationResult<StocktakeDto>> {
    const t = ctx.tenantId;
    const warehouseId = input.warehouseId.toLowerCase();
    await this.access.assert(trx, ctx, [warehouseId], 'STOCKTAKE');
    const lower = (ids?: string[]) => (ids ? [...new Set(ids.map((i) => i.toLowerCase()))] : undefined);
    const locationIds = lower(input.scope.locationIds);
    const itemIds = lower(input.scope.itemIds);
    const batchIds = lower(input.scope.batchIds);
    let locationPaths: string[] | undefined;
    if (locationIds) {
      const rows = await trx.selectFrom('warehouse_locations').select(['id', 'path']).where('tenant_id', '=', t).where('warehouse_id', '=', warehouseId).where('id', 'in', locationIds).execute();
      const missing = locationIds.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length) throw new DomainError('NOT_FOUND', 'Không tìm thấy location trong kho', { locationIds: missing });
      locationPaths = rows.map((r) => r.path).sort();
    }
    if (itemIds) {
      const rows = await trx.selectFrom('inventory_items').select('id').where('tenant_id', '=', t).where('id', 'in', itemIds).execute();
      const missing = itemIds.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length) throw new DomainError('NOT_FOUND', 'Không tìm thấy item', { itemIds: missing });
    }
    if (batchIds) {
      const rows = await trx.selectFrom('inventory_batches').select('id').where('tenant_id', '=', t).where('id', 'in', batchIds).execute();
      const missing = batchIds.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô', { batchIds: missing });
    }
    const now = new Date();
    const period = String(now.getUTCFullYear());
    const seqRow = await trx
      .insertInto('document_sequences')
      .values({ tenant_id: t, prefix: 'ST', period, next_value: 2 })
      .onConflict((oc) => oc.columns(['tenant_id', 'prefix', 'period']).doUpdateSet({ next_value: sql`document_sequences.next_value + 1` }))
      .returning('next_value')
      .executeTakeFirstOrThrow();
    const id = uuidv7();
    const scope = { ...(locationIds ? { locationIds, locationPaths } : {}), ...(itemIds ? { itemIds } : {}), ...(batchIds ? { batchIds } : {}) };
    await trx
      .insertInto('stocktakes')
      .values({
        id,
        tenant_id: t,
        stocktake_no: 'ST-' + period + '-' + String(Number(seqRow.next_value) - 1).padStart(6, '0'),
        application_id: ctx.applicationId,
        warehouse_id: warehouseId,
        scope_type: input.scopeType,
        scope: JSON.stringify(scope),
        status: 'DRAFT',
        freeze_mode: input.freezeMode,
        note: input.note ?? null,
        created_by: actorOf(ctx),
        created_at: now,
        updated_at: now,
      })
      .execute();
    await writeAudit(trx, ctx, { action: 'stocktake.created', resourceType: 'stocktake', resourceId: id, changes: { warehouseId, scopeType: input.scopeType, scope, freezeMode: input.freezeMode } });
    return { status: 201, body: await this.load(trx, t, id, false), resourceType: 'stocktake', resourceId: id };
  }

  /** Snapshot: mỗi stock key trong phạm vi có on_hand ≠ 0 thành một dòng (system_quantity); serial IN_STOCK/RESERVED tại key là expected. */
  async start(trx: Db, ctx: TenantContext, stocktakeId: string): Promise<MutationResult<StocktakeDto>> {
    const t = ctx.tenantId;
    const st = await this.lockOwned(trx, ctx, stocktakeId);
    assertStocktakeTransition(st.status as StocktakeStatus, 'START');
    const wh = await trx.selectFrom('warehouses').select(['id', 'status']).where('tenant_id', '=', t).where('id', '=', st.warehouse_id).forUpdate().executeTakeFirstOrThrow();
    if (wh.status !== 'ACTIVE') throw new DomainError('WAREHOUSE_NOT_ACTIVE', 'Kho không ở trạng thái ACTIVE', { warehouseIds: [wh.id] });
    const scope = stocktakeScopeOf(st.scope);
    const others = await trx
      .selectFrom('stocktakes')
      .select(['id', 'stocktake_no', 'scope'])
      .where('tenant_id', '=', t)
      .where('warehouse_id', '=', st.warehouse_id)
      .where('status', 'in', OPEN)
      .where('id', '<>', st.id)
      .execute();
    const clash = others.find((o) => scopesOverlap(scope, stocktakeScopeOf(o.scope)));
    if (clash) throw new DomainError('STOCKTAKE_IN_PROGRESS', 'Kho đang có kiểm kê mở chồng phạm vi (' + clash.stocktake_no + ')', { stocktakeId: clash.id, stocktakeNo: clash.stocktake_no });

    const seq = await trx
      .selectFrom('stock_movements')
      .select(sql<string | null>`max(seq)`.as('seq'))
      .where('tenant_id', '=', t)
      .where('warehouse_id', '=', st.warehouse_id)
      .executeTakeFirst();
    let q = trx
      .selectFrom('stock_balances as b')
      .innerJoin('inventory_items as i', (j) => j.onRef('i.tenant_id', '=', 'b.tenant_id').onRef('i.id', '=', 'b.item_id'))
      .leftJoin('warehouse_locations as l', (j) => j.onRef('l.tenant_id', '=', 'b.tenant_id').onRef('l.id', '=', 'b.location_id'))
      .leftJoin('inventory_batches as bt', (j) => j.onRef('bt.tenant_id', '=', 'b.tenant_id').onRef('bt.id', '=', 'b.batch_id'))
      .select(['b.location_id', 'b.item_id', 'b.batch_id', 'b.on_hand', 'l.path', 'i.tracking_type'])
      .where('b.tenant_id', '=', t)
      .where('b.warehouse_id', '=', st.warehouse_id)
      .where('b.on_hand', '<>', '0');
    if (scope.itemIds?.length) q = q.where('b.item_id', 'in', [...scope.itemIds]);
    if (scope.batchIds?.length) q = q.where('b.batch_id', 'in', [...scope.batchIds]);
    if (scope.locationPaths?.length) {
      const paths = [...scope.locationPaths];
      q = q.where(sql<boolean>`EXISTS (SELECT 1 FROM unnest(${paths}::text[]) p WHERE l.path = p OR starts_with(l.path, p || '/'))`);
    }
    const balances = await q.orderBy(sql`l.path NULLS FIRST`).orderBy('i.sku').orderBy(sql`bt.batch_number NULLS FIRST`).orderBy('b.id').execute();
    const lineRows = balances.map((b, i) => ({
      id: uuidv7(),
      tenant_id: t,
      stocktake_id: st.id,
      line_no: i + 1,
      warehouse_id: st.warehouse_id,
      location_id: b.location_id,
      item_id: b.item_id,
      batch_id: b.batch_id,
      from_snapshot: true,
      system_quantity: b.on_hand,
    }));
    for (const c of chunks(lineRows)) await trx.insertInto('stocktake_lines').values(c).execute();

    const serialItems = [...new Set(balances.filter((b) => SERIAL_TRACKED.has(b.tracking_type)).map((b) => b.item_id))];
    if (serialItems.length) {
      const lineByKey = new Map(lineRows.map((l) => [keyOf(l.location_id, l.item_id, l.batch_id), l.id]));
      const serials = await trx
        .selectFrom('inventory_serials')
        .select(['id', 'item_id', 'serial_number', 'location_id', 'batch_id'])
        .where('tenant_id', '=', t)
        .where('warehouse_id', '=', st.warehouse_id)
        .where('status', 'in', ['IN_STOCK', 'RESERVED'])
        .where('item_id', 'in', serialItems)
        .execute();
      const rows = serials.flatMap((s) => {
        const lineId = lineByKey.get(keyOf(s.location_id, s.item_id, s.batch_id));
        return lineId ? [{ tenant_id: t, stocktake_line_id: lineId, serial_number: s.serial_number, serial_id: s.id, expected: true }] : [];
      });
      for (const c of chunks(rows)) await trx.insertInto('stocktake_line_serials').values(c).execute();
    }
    const now = new Date();
    await trx
      .updateTable('stocktakes')
      .set({ status: 'COUNTING', snapshot_at: now, snapshot_seq: seq?.seq ?? null, version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', st.id)
      .execute();
    await writeAudit(trx, ctx, { action: 'stocktake.started', resourceType: 'stocktake', resourceId: st.id, changes: { lines: lineRows.length, snapshotSeq: seq?.seq ?? null } });
    return { status: 200, body: await this.load(trx, t, st.id, true), resourceType: 'stocktake', resourceId: st.id };
  }

  /** Ghi số đếm (ghi đè theo dòng ⇒ gửi lại cùng số là idempotent). Key chưa có trong snapshot → dòng "hàng lạ" (system 0). */
  async counts(trx: Db, ctx: TenantContext, stocktakeId: string, input: StocktakeCountsInput): Promise<MutationResult<StocktakeDto>> {
    const t = ctx.tenantId;
    const st = await this.lockOwned(trx, ctx, stocktakeId);
    assertStocktakeTransition(st.status as StocktakeStatus, 'COUNT');
    const scope = stocktakeScopeOf(st.scope);
    const lines = await trx.selectFrom('stocktake_lines').selectAll().where('tenant_id', '=', t).where('stocktake_id', '=', st.id).orderBy('line_no').execute();
    const byId = new Map(lines.map((l) => [l.id, l]));
    const byKey = new Map(lines.map((l) => [keyOf(l.location_id, l.item_id, l.batch_id), l]));

    // item của từng số đếm: theo dòng (lineId) hoặc itemId | externalProductId (mapping của app gọi)
    const refs = input.counts.map((c, i) => {
      if (!c.lineId) return { itemId: c.itemId, externalProductId: c.externalProductId };
      const line = byId.get(c.lineId.toLowerCase());
      if (!line) throw new DomainError('NOT_FOUND', 'Không tìm thấy dòng kiểm kê', { lineNo: i + 1, lineId: c.lineId });
      return { itemId: line.item_id };
    });
    const resolved = await this.stock.resolveItemRefs(trx, ctx, refs);
    const itemIds = [...new Set(resolved.map((r) => r.itemId))];
    const items = await trx
      .selectFrom('inventory_items as i')
      .innerJoin('units_of_measure as u', (j) => j.onRef('u.tenant_id', '=', 'i.tenant_id').onRef('u.id', '=', 'i.base_unit_id'))
      .select(['i.id', 'i.tracking_type', 'i.serial_uniqueness_scope', 'u.code as unit_code', 'u.allows_fraction'])
      .where('i.tenant_id', '=', t)
      .where('i.id', 'in', itemIds)
      .execute();
    const itemById = new Map(items.map((i) => [i.id, i]));
    const locIds = [...new Set(input.counts.map((c) => c.locationId?.toLowerCase()).filter((x): x is string => Boolean(x)))];
    const locs = locIds.length ? await trx.selectFrom('warehouse_locations').select(['id', 'path']).where('tenant_id', '=', t).where('warehouse_id', '=', st.warehouse_id).where('id', 'in', locIds).execute() : [];
    const pathOf = new Map(locs.map((l) => [l.id, l.path]));
    const batchIds = [...new Set(input.counts.map((c) => c.batchId?.toLowerCase()).filter((x): x is string => Boolean(x)))];
    const batches = batchIds.length ? await trx.selectFrom('inventory_batches').select(['id', 'item_id']).where('tenant_id', '=', t).where('id', 'in', batchIds).execute() : [];
    const batchItem = new Map(batches.map((b) => [b.id, b.item_id]));

    interface Planned { lineNo: number; line: LineRow | null; itemId: string; locationId: string | null; batchId: string | null; counted: string; serials: string[] | null; note: string | null }
    const planned: Planned[] = [];
    const seen = new Set<string>();
    input.counts.forEach((c, i) => {
      const lineNo = i + 1;
      const itemId = resolved[i]!.itemId;
      const item = itemById.get(itemId);
      if (!item) throw new DomainError('NOT_FOUND', 'Không tìm thấy item', { lineNo, itemId });
      let line: LineRow | null = c.lineId ? byId.get(c.lineId.toLowerCase())! : null;
      let locationId: string | null;
      let batchId: string | null;
      if (line) {
        locationId = line.location_id;
        batchId = line.batch_id;
      } else {
        locationId = c.locationId?.toLowerCase() ?? null;
        batchId = c.batchId?.toLowerCase() ?? null;
        if (locationId && !pathOf.has(locationId)) throw new DomainError('NOT_FOUND', 'Không tìm thấy location trong kho', { lineNo, locationId });
        if (batchId && batchItem.get(batchId) !== itemId) throw new DomainError('NOT_FOUND', 'Không tìm thấy lô của item', { lineNo, batchId });
        if (BATCH_TRACKED.has(item.tracking_type) && !batchId) throw new DomainError('BATCH_REQUIRED', 'Item theo lô: số đếm cần batchId', { lineNo, itemId });
        if (!BATCH_TRACKED.has(item.tracking_type) && batchId) throw new DomainError('TRACKING_TYPE_MISMATCH', 'Item không quản lý theo lô: bỏ batchId', { lineNo, itemId });
        line = byKey.get(keyOf(locationId, itemId, batchId)) ?? null;
        if (!line && !keyInScope({ locationPath: locationId ? pathOf.get(locationId)! : null, itemId, batchId }, scope)) {
          throw new DomainError('STOCKTAKE_OUT_OF_SCOPE', 'Key đếm nằm ngoài phạm vi kiểm kê', { lineNo, itemId, locationId, batchId });
        }
      }
      const k = keyOf(locationId, itemId, batchId);
      if (seen.has(k)) throw new DomainError('VALIDATION_FAILED', 'Một key chỉ được đếm một lần mỗi request', { lineNo, itemId, locationId, batchId });
      seen.add(k);
      const counted = qty(c.countedQuantity);
      if (!item.allows_fraction && !counted.isInteger()) throw new DomainError('FRACTIONAL_QUANTITY_NOT_ALLOWED', 'Đơn vị ' + item.unit_code + ' chỉ nhận số nguyên', { lineNo, quantity: c.countedQuantity });
      const isSerial = SERIAL_TRACKED.has(item.tracking_type);
      if (!isSerial && c.serials !== undefined) throw new DomainError('TRACKING_TYPE_MISMATCH', 'Item không quản lý theo serial: bỏ serials', { lineNo, itemId });
      if (isSerial) assertSerialLine(lineNo, counted, c.serials ?? null);
      planned.push({ lineNo, line, itemId, locationId, batchId, counted: fmt(counted), serials: isSerial ? (c.serials ?? []) : null, note: c.note ?? null });
    });
    assertNoDuplicateSerials(
      planned.filter((p) => p.serials).map((p) => ({ lineNo: p.lineNo, itemId: p.itemId, scope: itemById.get(p.itemId)!.serial_uniqueness_scope === 'TENANT' ? 'TENANT' : 'ITEM', serials: p.serials! })),
    );

    // dòng "hàng lạ"
    let nextNo = lines.reduce((m, l) => Math.max(m, l.line_no), 0);
    const fresh = planned.filter((p) => !p.line).map((p) => {
      const row = { id: uuidv7(), tenant_id: t, stocktake_id: st.id, line_no: ++nextNo, warehouse_id: st.warehouse_id, location_id: p.locationId, item_id: p.itemId, batch_id: p.batchId, from_snapshot: false, system_quantity: '0' };
      p.line = { ...row, counted_quantity: null, difference: null, counted_by: null, counted_at: null, note: null };
      return row;
    });
    for (const c of chunks(fresh)) await trx.insertInto('stocktake_lines').values(c).execute();

    const now = new Date();
    const actor = actorOf(ctx);
    for (const p of planned) {
      await trx
        .updateTable('stocktake_lines')
        .set({ counted_quantity: p.counted, counted_by: actor, counted_at: now, note: p.note })
        .where('tenant_id', '=', t)
        .where('id', '=', p.line!.id)
        .execute();
    }

    // serial: danh sách đếm thay thế lần đếm trước của dòng
    const serialPlans = planned.filter((p) => p.serials);
    if (serialPlans.length) {
      const lineIds = serialPlans.map((p) => p.line!.id);
      const allLineIds = lines.map((l) => l.id).concat(fresh.map((f) => f.id));
      // một serial chỉ được đếm ở một dòng của kiểm kê
      const elsewhere = await trx
        .selectFrom('stocktake_line_serials as s')
        .innerJoin('stocktake_lines as l', (j) => j.onRef('l.tenant_id', '=', 's.tenant_id').onRef('l.id', '=', 's.stocktake_line_id'))
        .select(['l.line_no', 'l.item_id', 's.serial_number'])
        .where('s.tenant_id', '=', t)
        .where(sql<boolean>`s.stocktake_line_id = ANY(${allLineIds}::uuid[])`)
        .where(sql<boolean>`NOT (s.stocktake_line_id = ANY(${lineIds}::uuid[]))`)
        .where('s.counted', '=', true)
        .where(sql<boolean>`s.serial_number = ANY(${[...new Set(serialPlans.flatMap((p) => p.serials!))]}::text[])`)
        .execute();
      const dup = elsewhere.filter((e) => serialPlans.some((p) => p.itemId === e.item_id && p.serials!.includes(e.serial_number)));
      if (dup.length) {
        throw new DomainError('STOCKTAKE_SERIAL_CONFLICT', 'Serial đã được đếm ở dòng khác của kiểm kê', { serials: dup.slice(0, 100).map((d) => ({ serialNumber: d.serial_number, countedOnLineNo: d.line_no })) });
      }
      await sql`DELETE FROM stocktake_line_serials WHERE tenant_id = ${t}::uuid AND stocktake_line_id = ANY(${lineIds}::uuid[]) AND NOT expected`.execute(trx);
      await sql`UPDATE stocktake_line_serials SET counted = false WHERE tenant_id = ${t}::uuid AND stocktake_line_id = ANY(${lineIds}::uuid[]) AND counted`.execute(trx);
      const known = await trx
        .selectFrom('inventory_serials')
        .select(['id', 'item_id', 'serial_number'])
        .where('tenant_id', '=', t)
        .where('item_id', 'in', [...new Set(serialPlans.map((p) => p.itemId))])
        .where(sql<boolean>`serial_number = ANY(${[...new Set(serialPlans.flatMap((p) => p.serials!))]}::text[])`)
        .execute();
      const idOf = new Map(known.map((k) => [k.item_id + '|' + k.serial_number, k.id]));
      const rows = serialPlans.flatMap((p) =>
        p.serials!.map((sn) => ({ tenant_id: t, stocktake_line_id: p.line!.id, serial_number: sn, serial_id: idOf.get(p.itemId + '|' + sn) ?? null, expected: false, counted: true })),
      );
      for (const c of chunks(rows)) {
        await trx
          .insertInto('stocktake_line_serials')
          .values(c)
          .onConflict((oc) => oc.columns(['stocktake_line_id', 'serial_number']).doUpdateSet({ counted: true }))
          .execute();
      }
    }
    await trx.updateTable('stocktakes').set({ version: sql`version + 1` }).where('tenant_id', '=', t).where('id', '=', st.id).execute();
    return { status: 200, body: await this.load(trx, t, st.id, true), resourceType: 'stocktake', resourceId: st.id };
  }

  async submit(trx: Db, ctx: TenantContext, stocktakeId: string): Promise<MutationResult<StocktakeDto>> {
    const t = ctx.tenantId;
    const st = await this.lockOwned(trx, ctx, stocktakeId);
    assertStocktakeTransition(st.status as StocktakeStatus, 'SUBMIT');
    // BR-12: phải đếm đủ mọi dòng (mọi lô) của snapshot
    const uncounted = await trx
      .selectFrom('stocktake_lines')
      .select('line_no')
      .where('tenant_id', '=', t)
      .where('stocktake_id', '=', st.id)
      .where('counted_quantity', 'is', null)
      .orderBy('line_no')
      .execute();
    if (uncounted.length) {
      throw new DomainError('STOCKTAKE_INCOMPLETE', 'Còn ' + uncounted.length + ' dòng chưa đếm', { uncountedCount: uncounted.length, lineNos: uncounted.slice(0, 100).map((u) => u.line_no) });
    }
    await trx
      .updateTable('stocktakes')
      .set({ status: 'SUBMITTED', submitted_at: new Date(), version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', st.id)
      .execute();
    await writeAudit(trx, ctx, { action: 'stocktake.submitted', resourceType: 'stocktake', resourceId: st.id });
    return { status: 200, body: await this.load(trx, t, st.id, true), resourceType: 'stocktake', resourceId: st.id };
  }

  /**
   * Sinh STOCKTAKE_ADJUSTMENT qua PostingService (miễn freeze của chính kiểm kê): dòng số lượng điều chỉnh counted − system;
   * dòng serial theo planSerialCountAdjustment trên trạng thái hiện tại (MISSING → LOST, UNEXPECTED → nhập).
   * Trạng thái serial đọc không khóa — PostingService kiểm lại dưới khóa serial; đổi chen giữa → lỗi, gọi lại complete.
   * Điều chỉnh làm tồn âm/vượt reserved → INSUFFICIENT_STOCK (đếm lại hoặc bỏ giữ hàng); details.stocktakeLineNos ánh xạ dòng chứng từ → dòng kiểm kê.
   */
  async complete(trx: Db, ctx: TenantContext, stocktakeId: string, input: CompleteStocktakeInput): Promise<MutationResult<CompleteResponse>> {
    const t = ctx.tenantId;
    const st = await this.lockOwned(trx, ctx, stocktakeId);
    assertStocktakeTransition(st.status as StocktakeStatus, 'COMPLETE');
    const lines = await trx.selectFrom('stocktake_lines').selectAll().where('tenant_id', '=', t).where('stocktake_id', '=', st.id).orderBy('line_no').execute();
    const items = lines.length
      ? await trx
          .selectFrom('inventory_items')
          .select(['id', 'tracking_type', 'allocation_strategy', 'serial_uniqueness_scope', 'base_unit_id'])
          .where('tenant_id', '=', t)
          .where('id', 'in', [...new Set(lines.map((l) => l.item_id))])
          .execute()
      : [];
    const itemById = new Map(items.map((i) => [i.id, i]));
    const serialLines = lines.filter((l) => SERIAL_TRACKED.has(itemById.get(l.item_id)!.tracking_type));
    const lineSerials = serialLines.length
      ? await trx
          .selectFrom('stocktake_line_serials')
          .select(['stocktake_line_id', 'serial_number', 'expected', 'counted'])
          .where('tenant_id', '=', t)
          .where(sql<boolean>`stocktake_line_id = ANY(${serialLines.map((l) => l.id)}::uuid[])`)
          .orderBy('serial_number')
          .execute()
      : [];
    const states = new Map<string, SerialState>();
    if (lineSerials.length) {
      const rows = await trx
        .selectFrom('inventory_serials')
        .select(['id', 'item_id', 'serial_number', 'status', 'warehouse_id', 'location_id', 'batch_id'])
        .where('tenant_id', '=', t)
        .where('item_id', 'in', [...new Set(serialLines.map((l) => l.item_id))])
        .where(sql<boolean>`serial_number = ANY(${[...new Set(lineSerials.map((s) => s.serial_number))]}::text[])`)
        .execute();
      for (const r of rows) states.set(r.item_id + '|' + r.serial_number, { id: r.id, status: r.status as SerialStatus, warehouseId: r.warehouse_id, locationId: r.location_id, batchId: r.batch_id });
    }

    const resolved: ResolvedLine[] = [];
    const stocktakeLineOf: Record<number, number> = {};
    const conflicts: SerialConflict[] = [];
    const push = (l: LineRow, direction: 'IN' | 'OUT', quantity: ReturnType<typeof qty>, serials: string[] | null) => {
      const item = itemById.get(l.item_id)!;
      const lineNo = resolved.length + 1;
      stocktakeLineOf[lineNo] = l.line_no;
      const batch = BATCH_TRACKED.has(item.tracking_type);
      resolved.push({
        lineNo,
        itemId: l.item_id,
        externalProductId: null,
        quantity,
        inputQuantity: fmt(quantity),
        inputUnitId: item.base_unit_id,
        conversionFactor: qty(1),
        unitCost: null,
        direction,
        note: 'stocktake ' + st.stocktake_no + ' line ' + l.line_no,
        trackingType: item.tracking_type,
        allocationStrategy: item.allocation_strategy,
        batchId: direction === 'IN' && batch ? l.batch_id : null,
        // BATCH_SERIAL: lô chân xuất suy từ serial
        allocations: direction === 'OUT' && item.tracking_type === 'BATCH' ? [{ batchId: l.batch_id!, quantity }] : null,
        serials,
        serialStatus: serials && direction === 'OUT' ? 'LOST' : null,
        serialScope: item.serial_uniqueness_scope,
        sourceLocationId: direction === 'OUT' ? l.location_id : null,
        targetLocationId: direction === 'IN' ? l.location_id : null,
      });
    };
    for (const l of lines) {
      const item = itemById.get(l.item_id)!;
      if (SERIAL_TRACKED.has(item.tracking_type)) {
        const plan = planSerialCountAdjustment(
          l.line_no,
          { warehouseId: l.warehouse_id, locationId: l.location_id, batchId: l.batch_id },
          lineSerials.filter((s) => s.stocktake_line_id === l.id).map((s) => ({ serialNumber: s.serial_number, expected: s.expected, counted: s.counted, state: states.get(l.item_id + '|' + s.serial_number) })),
        );
        conflicts.push(...plan.conflicts);
        if (plan.outbound.length) push(l, 'OUT', qty(plan.outbound.length), plan.outbound);
        if (plan.inbound.length) push(l, 'IN', qty(plan.inbound.length), plan.inbound);
        continue;
      }
      const adj = quantityAdjustment(qty(l.system_quantity), qty(l.counted_quantity!));
      if (adj) push(l, adj.direction, adj.quantity, null);
    }
    if (conflicts.length) {
      throw new DomainError('STOCKTAKE_SERIAL_CONFLICT', 'Serial đếm thấy đang ở nơi khác / trạng thái không nhận được — xử lý thủ công rồi hoàn tất lại', { serials: conflicts.slice(0, 100) });
    }

    let posted: PostingResponse | null = null;
    if (resolved.length) {
      try {
        posted = (
          await this.posting.post(
            trx,
            ctx,
            {
              documentType: 'STOCKTAKE_ADJUSTMENT',
              targetWarehouseId: st.warehouse_id,
              reasonCode: 'STOCKTAKE',
              occurredAt: input.occurredAt ?? null,
              note: input.note ?? st.note,
              stocktakeId: st.id,
              metadata: { stocktakeId: st.id, stocktakeNo: st.stocktake_no },
            },
            resolved,
          )
        ).body;
      } catch (e) {
        if (e instanceof DomainError) {
          const details = e.details && typeof e.details === 'object' ? e.details : {};
          throw new DomainError(e.code, e.message, { ...details, stocktakeLineNos: stocktakeLineOf });
        }
        throw e;
      }
    }
    const now = new Date();
    await trx
      .updateTable('stocktakes')
      .set({ status: 'COMPLETED', completed_at: now, adjustment_document_id: posted?.document.id ?? null, version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', st.id)
      .execute();
    const dto = await this.load(trx, t, st.id, true);
    await writeOutbox(trx, {
      tenantId: t,
      type: 'inventory.stocktaking.completed',
      aggregateType: 'stocktake',
      aggregateId: st.id,
      correlationId: ctx.requestId,
      data: {
        stocktakeId: st.id,
        stocktakeNo: st.stocktake_no,
        warehouseId: st.warehouse_id,
        adjustmentDocumentId: posted?.document.id ?? null,
        adjustmentDocumentNo: posted?.document.documentNo ?? null,
        summary: dto.summary,
        lines: dto
          .lines!.filter((l) => l.difference !== null && !qty(l.difference).isZero())
          .map((l) => ({ lineNo: l.lineNo, itemId: l.itemId, locationId: l.locationId, batchId: l.batchId, systemQuantity: l.systemQuantity, countedQuantity: l.countedQuantity, difference: l.difference })),
      },
    });
    await writeAudit(trx, ctx, { action: 'stocktake.completed', resourceType: 'stocktake', resourceId: st.id, changes: { adjustmentDocumentId: posted?.document.id ?? null } });
    return { status: 200, body: { stocktake: dto, document: posted?.document ?? null, movements: posted?.movements ?? [] }, resourceType: 'stocktake', resourceId: st.id };
  }

  async cancel(trx: Db, ctx: TenantContext, stocktakeId: string, input: CancelStocktakeInput): Promise<MutationResult<StocktakeDto>> {
    const t = ctx.tenantId;
    const st = await this.lockOwned(trx, ctx, stocktakeId);
    assertStocktakeTransition(st.status as StocktakeStatus, 'CANCEL');
    await trx
      .updateTable('stocktakes')
      .set({ status: 'CANCELLED', cancelled_reason: input.reason ?? null, cancelled_at: new Date(), version: sql`version + 1` })
      .where('tenant_id', '=', t)
      .where('id', '=', st.id)
      .execute();
    await writeAudit(trx, ctx, { action: 'stocktake.cancelled', resourceType: 'stocktake', resourceId: st.id, changes: { from: st.status, reason: input.reason ?? null } });
    return { status: 200, body: await this.load(trx, t, st.id, false), resourceType: 'stocktake', resourceId: st.id };
  }

  async get(ctx: TenantContext, stocktakeId: string): Promise<StocktakeDto> {
    const id = requireUuid(stocktakeId, 'kiểm kê');
    const r = await this.db.selectFrom('stocktakes').select(['id', 'warehouse_id']).where('tenant_id', '=', ctx.tenantId).where('id', '=', id).executeTakeFirst();
    if (!r) throw new DomainError('NOT_FOUND', 'Không tìm thấy kiểm kê');
    await this.access.assert(this.db, ctx, [r.warehouse_id], 'READ');
    return this.load(this.db, ctx.tenantId, id, true);
  }

  async list(ctx: TenantContext, q: { limit: number; cursor?: string; status?: string; warehouseId?: string }) {
    const ids = q.warehouseId ? [q.warehouseId.toLowerCase()] : await this.access.accessibleIds(this.db, ctx, 'READ');
    if (q.warehouseId) await this.access.assert(this.db, ctx, ids as string[], 'READ');
    if (ids !== 'ALL' && !ids.length) return { data: [], page: EMPTY_PAGE };
    let query = this.db.selectFrom('stocktakes').select('id').where('tenant_id', '=', ctx.tenantId);
    if (ids !== 'ALL') query = query.where('warehouse_id', 'in', ids);
    if (q.status) query = query.where('status', '=', q.status);
    const cursor = decodeCursor(q.cursor);
    if (cursor) query = query.where('id', '<', cursor);
    const rows = await query.orderBy('id', 'desc').limit(q.limit + 1).execute();
    const page = toPage(rows, q.limit, (r) => r.id, (r) => r.id);
    const data = await Promise.all(page.data.map((id) => this.load(this.db, ctx.tenantId, id, false)));
    return { data, page: page.page };
  }

  /** Kiểm kê của tenant (404) + quyền STOCKTAKE trên kho (403); khóa hàng stocktakes FOR UPDATE. */
  private async lockOwned(trx: Db, ctx: TenantContext, stocktakeId: string): Promise<StocktakeRow> {
    const id = requireUuid(stocktakeId, 'kiểm kê');
    const head = await trx.selectFrom('stocktakes').select(['id', 'warehouse_id']).where('tenant_id', '=', ctx.tenantId).where('id', '=', id).executeTakeFirst();
    if (!head) throw new DomainError('NOT_FOUND', 'Không tìm thấy kiểm kê');
    await this.access.assert(trx, ctx, [head.warehouse_id], 'STOCKTAKE');
    return trx.selectFrom('stocktakes').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
  }

  async load(db: Db, t: string, id: string, withLines: boolean): Promise<StocktakeDto> {
    const r = await db.selectFrom('stocktakes').selectAll().where('tenant_id', '=', t).where('id', '=', id).executeTakeFirst();
    if (!r) throw new DomainError('NOT_FOUND', 'Không tìm thấy kiểm kê');
    const sum = await db
      .selectFrom('stocktake_lines')
      .select([
        sql<string>`count(*)`.as('total'),
        sql<string>`count(counted_quantity)`.as('counted'),
        sql<string>`count(*) FILTER (WHERE difference <> 0)`.as('diff'),
      ])
      .where('tenant_id', '=', t)
      .where('stocktake_id', '=', id)
      .executeTakeFirstOrThrow();
    const scope = (r.scope ?? {}) as { locationIds?: string[]; itemIds?: string[]; batchIds?: string[] };
    const dto: StocktakeDto = {
      id: r.id,
      stocktakeNo: r.stocktake_no,
      warehouseId: r.warehouse_id,
      scopeType: r.scope_type,
      scope: { ...(scope.locationIds ? { locationIds: scope.locationIds } : {}), ...(scope.itemIds ? { itemIds: scope.itemIds } : {}), ...(scope.batchIds ? { batchIds: scope.batchIds } : {}) },
      freezeMode: r.freeze_mode,
      status: r.status as StocktakeStatus,
      snapshotAt: r.snapshot_at ? r.snapshot_at.toISOString() : null,
      snapshotSeq: r.snapshot_seq,
      adjustmentDocumentId: r.adjustment_document_id,
      cancelledReason: r.cancelled_reason,
      note: r.note,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      createdBy: r.created_by,
      submittedAt: r.submitted_at ? r.submitted_at.toISOString() : null,
      completedAt: r.completed_at ? r.completed_at.toISOString() : null,
      cancelledAt: r.cancelled_at ? r.cancelled_at.toISOString() : null,
      version: r.version,
      summary: { lineCount: Number(sum.total), countedLines: Number(sum.counted), uncountedLines: Number(sum.total) - Number(sum.counted), differenceLines: Number(sum.diff) },
    };
    if (!withLines) return dto;
    const lines = await db
      .selectFrom('stocktake_lines as l')
      .innerJoin('inventory_items as i', (j) => j.onRef('i.tenant_id', '=', 'l.tenant_id').onRef('i.id', '=', 'l.item_id'))
      .selectAll('l')
      .select(['i.sku', 'i.tracking_type'])
      .where('l.tenant_id', '=', t)
      .where('l.stocktake_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const serialLineIds = lines.filter((l) => SERIAL_TRACKED.has(l.tracking_type)).map((l) => l.id);
    const serials = serialLineIds.length
      ? await db
          .selectFrom('stocktake_line_serials')
          .select(['stocktake_line_id', 'serial_number', 'result'])
          .where('tenant_id', '=', t)
          .where(sql<boolean>`stocktake_line_id = ANY(${serialLineIds}::uuid[])`)
          .orderBy('serial_number')
          .execute()
      : [];
    const byLine = new Map<string, { found: string[]; missing: string[]; unexpected: string[] }>();
    for (const id of serialLineIds) byLine.set(id, { found: [], missing: [], unexpected: [] });
    for (const s of serials) {
      const b = byLine.get(s.stocktake_line_id)!;
      (s.result === 'FOUND' ? b.found : s.result === 'MISSING' ? b.missing : b.unexpected).push(s.serial_number);
    }
    dto.lines = lines.map((l) => ({
      id: l.id,
      lineNo: l.line_no,
      itemId: l.item_id,
      sku: l.sku,
      locationId: l.location_id,
      batchId: l.batch_id,
      fromSnapshot: l.from_snapshot,
      systemQuantity: n(l.system_quantity),
      countedQuantity: nn(l.counted_quantity),
      difference: nn(l.difference),
      countedBy: l.counted_by,
      countedAt: l.counted_at ? l.counted_at.toISOString() : null,
      note: l.note,
      ...(byLine.has(l.id) ? { serials: byLine.get(l.id)! } : {}),
    }));
    return dto;
  }
}

