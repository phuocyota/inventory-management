import { z } from 'zod';
import {
  ALLOCATION_STRATEGIES,
  BATCH_STATUSES,
  DOCUMENT_TYPES,
  EXPORT_DOCUMENT_TYPES,
  IMPORT_DOCUMENT_TYPES,
  LOCATION_TYPES,
  MASTER_STATUSES,
  RESERVATION_STATUSES,
  SCOPES,
  SERIAL_ADJUSTMENT_STATUSES,
  SERIAL_STATUSES,
  SERIAL_UNIQUENESS_SCOPES,
  STOCKTAKE_FREEZE_MODES,
  STOCKTAKE_SCOPE_TYPES,
  STOCKTAKE_STATUSES,
  TRACKING_TYPES,
  UNIT_DIMENSIONS,
  WAREHOUSE_TYPES,
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_STATUSES,
} from './enums.js';
import { isKnownEventPattern } from './events.js';

/** Số lượng dương dạng chuỗi thập phân, tối đa 6 chữ số thập phân. */
export const positiveQuantity = z
  .string()
  .regex(/^(0|[1-9]\d{0,13})(\.\d{1,6})?$/, 'quantity phải là chuỗi thập phân, tối đa 6 chữ số thập phân')
  .refine((v) => /[1-9]/.test(v), 'quantity phải > 0');
export const nonNegativeDecimal = z
  .string()
  .regex(/^(0|[1-9]\d{0,13})(\.\d{1,6})?$/, 'phải là chuỗi thập phân không âm, tối đa 6 chữ số thập phân');

const code = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'chỉ gồm chữ, số, . _ -');
const externalId = z.string().trim().min(1).max(128);
const metadata = z.record(z.string(), z.unknown()).optional();
const uuid = z.uuid();
/** Ngày lịch YYYY-MM-DD (ngày lô, BR-05). */
export const isoDay = z.iso.date();

export const externalRefSchema = z.strictObject({ type: z.string().trim().min(1).max(64), id: externalId });

// ---------- Warehouses ----------
export const createWarehouseSchema = z.strictObject({
  code,
  name: z.string().trim().min(1).max(255),
  warehouseType: z.enum(WAREHOUSE_TYPES),
  parentWarehouseId: uuid.optional(),
  /** P2-07: mọi chân ghi sổ ở kho này phải chỉ định location. */
  locationRequired: z.boolean().default(false),
  address: z.record(z.string(), z.unknown()).optional(),
  metadata,
});
export const updateWarehouseSchema = z.strictObject({
  version: z.number().int().positive(),
  name: z.string().trim().min(1).max(255).optional(),
  status: z.enum(MASTER_STATUSES).optional(),
  locationRequired: z.boolean().optional(),
  address: z.record(z.string(), z.unknown()).nullable().optional(),
  metadata,
});

// ---------- Locations (P2-07) ----------
export const createLocationSchema = z.strictObject({
  code,
  name: z.string().trim().min(1).max(255).optional(),
  locationType: z.enum(LOCATION_TYPES),
  parentLocationId: uuid.optional(),
  /** Chỉ location lá is_pickable mới được xuất bán/giữ hàng (ISSUE, PRODUCTION_CONSUMPTION, reservation). */
  isPickable: z.boolean().default(true),
  metadata,
});
export const updateLocationSchema = z.strictObject({
  version: z.number().int().positive(),
  name: z.string().trim().min(1).max(255).nullable().optional(),
  isPickable: z.boolean().optional(),
  status: z.enum(MASTER_STATUSES).optional(),
  metadata,
});

// ---------- Units ----------
export const createUnitSchema = z.strictObject({
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(100),
  dimension: z.enum(UNIT_DIMENSIONS),
  factorToDimensionBase: positiveQuantity,
  allowsFraction: z.boolean().default(true),
});

// ---------- Items ----------
const unitRef = z.string().trim().min(1).max(64); // unit code hoặc unit id
export const createItemSchema = z.strictObject({
  sku: code,
  name: z.string().trim().min(1).max(255),
  description: z.string().max(4000).optional(),
  baseUnit: unitRef,
  trackingType: z.enum(TRACKING_TYPES).default('QUANTITY'),
  /** Phạm vi unique của serial (I-02): ITEM (mặc định) hoặc TENANT. */
  serialUniquenessScope: z.enum(SERIAL_UNIQUENESS_SCOPES).default('ITEM'),
  allocationStrategy: z.enum(ALLOCATION_STRATEGIES).default('FEFO'),
  requireExpiryDate: z.boolean().default(false),
  defaultShelfLifeDays: z.number().int().min(1).max(36500).optional(),
  lowStockThreshold: nonNegativeDecimal.optional(),
  externalProductId: externalId.optional(),
  unitConversions: z.array(z.strictObject({ unit: unitRef, factorToBase: positiveQuantity })).max(20).optional(),
  metadata,
});
export const updateItemSchema = z.strictObject({
  version: z.number().int().positive(),
  name: z.string().trim().min(1).max(255).optional(),
  description: z.string().max(4000).nullable().optional(),
  status: z.enum(MASTER_STATUSES).optional(),
  trackingType: z.enum(TRACKING_TYPES).optional(),
  allocationStrategy: z.enum(ALLOCATION_STRATEGIES).optional(),
  requireExpiryDate: z.boolean().optional(),
  defaultShelfLifeDays: z.number().int().min(1).max(36500).nullable().optional(),
  baseUnit: unitRef.optional(),
  lowStockThreshold: nonNegativeDecimal.nullable().optional(),
  metadata,
});
export const addMappingSchema = z.strictObject({ externalProductId: externalId, defaultUnit: unitRef.optional() });
export const addUnitConversionSchema = z.strictObject({ unit: unitRef, factorToBase: positiveQuantity });
export const itemWarehouseSettingSchema = z.strictObject({ lowStockThreshold: nonNegativeDecimal.nullable() });

// ---------- Stock operations ----------
const itemRef = {
  itemId: uuid.optional(),
  externalProductId: externalId.optional(),
};
const requireItemRef = (l: { itemId?: string; externalProductId?: string }) => Boolean(l.itemId || l.externalProductId);
const itemRefMessage = { message: 'mỗi dòng cần itemId hoặc externalProductId' };

const lineBase = {
  ...itemRef,
  quantity: positiveQuantity,
  unit: unitRef.optional(),
  unitCost: nonNegativeDecimal.optional(),
  note: z.string().max(1000).optional(),
};
/** Lô khi nhập: tạo mới theo batchNumber hoặc dùng lại lô đã có (metadata phải khớp, BR-06). */
export const batchInputSchema = z.strictObject({
  batchNumber: z.string().trim().min(1).max(64),
  manufacturedOn: isoDay.optional(),
  expiresOn: isoDay.optional(),
  metadata,
});
/** Phân bổ lô khi xuất; quantity theo cùng đơn vị với dòng. */
export const allocationInputSchema = z.strictObject({ batchId: uuid, quantity: positiveQuantity });
/** Số serial: không khoảng trắng đầu/cuối, không ký tự điều khiển. */
export const serialNumberSchema = z
  .string()
  .max(128)
  .regex(/^\S(.*\S)?$/u, 'serial không được rỗng hoặc có khoảng trắng đầu/cuối')
  .regex(/^[^\p{Cc}]+$/u, 'serial không được chứa ký tự điều khiển');
/** Serial của dòng (item SERIAL): số serial = số lượng theo đơn vị cơ sở (BR-16: tối đa 10.000/dòng). */
const serials = { serials: z.array(serialNumberSchema).min(1).max(10000).optional() };
const inboundBatch = { batch: batchInputSchema.optional(), batchId: uuid.optional() };
const outboundBatch = { batchId: uuid.optional(), allocations: z.array(allocationInputSchema).min(1).max(100).optional() };
type BatchFields = { batch?: unknown; batchId?: string; allocations?: unknown[] };
const batchFieldsExclusive = (l: BatchFields) => [l.batch, l.batchId, l.allocations].filter((x) => x !== undefined).length <= 1;
const batchFieldsMessage = { message: 'chỉ dùng một trong batch, batchId, allocations' };

/** P2-07: location của dòng (nhập: nơi đặt hàng; xuất/điều chỉnh: nơi lấy/ghi). */
const lineLocation = { locationId: uuid.optional() };
const importLine = z.strictObject({ ...lineBase, ...lineLocation, ...inboundBatch, ...serials }).refine(requireItemRef, itemRefMessage).refine(batchFieldsExclusive, batchFieldsMessage);
const outboundLine = z.strictObject({ ...lineBase, ...lineLocation, ...outboundBatch, ...serials }).refine(requireItemRef, itemRefMessage).refine(batchFieldsExclusive, batchFieldsMessage);
/** Dòng chuyển kho: location nguồn/đích riêng (chuyển nội kho giữa hai location). */
const transferLine = z
  .strictObject({ ...lineBase, sourceLocationId: uuid.optional(), targetLocationId: uuid.optional(), ...outboundBatch, ...serials })
  .refine(requireItemRef, itemRefMessage)
  .refine(batchFieldsExclusive, batchFieldsMessage);

const documentCommon = {
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  reasonCode: z.string().trim().min(1).max(64).optional(),
  externalRef: externalRefSchema.optional(),
  note: z.string().max(2000).optional(),
  metadata,
};
const lines = <T extends z.ZodType>(line: T) => z.array(line).min(1).max(500);

export const stockImportSchema = z.strictObject({
  type: z.enum(IMPORT_DOCUMENT_TYPES).default('RECEIPT'),
  warehouseId: uuid,
  supplierCode: code.optional(),
  ...documentCommon,
  lines: lines(importLine),
});
export const stockExportSchema = z
  .strictObject({
    type: z.enum(EXPORT_DOCUMENT_TYPES).default('ISSUE'),
    warehouseId: uuid,
    ...documentCommon,
    lines: lines(outboundLine),
  })
  .refine((d) => d.type !== 'DISPOSAL' || Boolean(d.reasonCode), {
    message: 'DISPOSAL bắt buộc reasonCode',
    path: ['reasonCode'],
  });
export const stockTransferSchema = z
  .strictObject({
    sourceWarehouseId: uuid,
    targetWarehouseId: uuid,
    ...documentCommon,
    lines: lines(transferLine),
  })
  .refine(
    (d) =>
      d.sourceWarehouseId.toLowerCase() !== d.targetWarehouseId.toLowerCase() ||
      d.lines.every((l) => (l.sourceLocationId?.toLowerCase() ?? null) !== (l.targetLocationId?.toLowerCase() ?? null)),
    {
      message: 'chuyển trong cùng kho: location nguồn và đích của mỗi dòng phải khác nhau (không location = null)',
      path: ['lines'],
    },
  );
export const stockAdjustmentSchema = z.strictObject({
  warehouseId: uuid,
  ...documentCommon,
  reasonCode: z.string().trim().min(1).max(64),
  lines: lines(
    z
      .strictObject({
        ...lineBase,
        ...lineLocation,
        direction: z.enum(['IN', 'OUT']),
        batch: batchInputSchema.optional(),
        ...outboundBatch,
        ...serials,
        /** Trạng thái serial sau điều chỉnh giảm (mặc định LOST). */
        serialStatus: z.enum(SERIAL_ADJUSTMENT_STATUSES).optional(),
      })
      .refine(requireItemRef, itemRefMessage)
      .refine(batchFieldsExclusive, batchFieldsMessage)
      .refine((l) => l.direction === 'IN' || l.batch === undefined, { message: 'batch (tạo lô) chỉ dùng cho dòng IN', path: ['batch'] })
      .refine((l) => l.direction === 'OUT' || l.allocations === undefined, { message: 'allocations chỉ dùng cho dòng OUT', path: ['allocations'] })
      .refine((l) => l.serialStatus === undefined || (l.direction === 'OUT' && l.serials !== undefined), { message: 'serialStatus chỉ dùng cho dòng OUT có serials', path: ['serialStatus'] }),
  ),
});
export const availabilitySchema = z.strictObject({
  warehouseId: uuid.optional(),
  items: z
    .array(z.strictObject({ ...itemRef }).refine(requireItemRef, itemRefMessage))
    .min(1)
    .max(200),
  /** Bỏ phần tồn thuộc lô đã hết hạn (theo ngày của tenant). */
  excludeExpired: z.boolean().optional(),
});
// ---------- Reservations (P2-05) ----------
/** Dòng giữ hàng: như dòng xuất (lô tường minh / tự phân bổ, serial) nhưng không có unitCost. */
const reservationLine = z
  .strictObject({ ...itemRef, quantity: positiveQuantity, unit: unitRef.optional(), ...lineLocation, ...outboundBatch, ...serials })
  .refine(requireItemRef, itemRefMessage)
  .refine(batchFieldsExclusive, batchFieldsMessage);
export const createReservationSchema = z.strictObject({
  warehouseId: uuid,
  /** TTL giữ hàng; mặc định theo tenant (settings.reservationDefaultTtlSeconds) hoặc 900s; tối đa theo cấu hình service. */
  ttlSeconds: z.number().int().min(1).max(30 * 24 * 3600).optional(),
  externalRef: externalRefSchema.optional(),
  note: z.string().max(2000).optional(),
  metadata,
  lines: lines(reservationLine),
});
export const releaseReservationSchema = z.strictObject({
  reason: z.string().trim().min(1).max(64),
});
export const confirmReservationSchema = z.strictObject({
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  note: z.string().max(2000).optional(),
});

// ---------- Stocktakes (P2-08) ----------
const idList = (max: number) => z.array(uuid).min(1).max(max).optional();
export const createStocktakeSchema = z
  .strictObject({
    warehouseId: uuid,
    scopeType: z.enum(STOCKTAKE_SCOPE_TYPES),
    /** Bộ lọc AND với nhau; locationIds gồm cả location con. */
    scope: z.strictObject({ locationIds: idList(200), itemIds: idList(1000), batchIds: idList(1000) }).default({}),
    freezeMode: z.enum(STOCKTAKE_FREEZE_MODES).default('NONE'),
    note: z.string().max(2000).optional(),
  })
  .refine(
    (d) =>
      (d.scopeType !== 'LOCATION' || Boolean(d.scope.locationIds)) &&
      (d.scopeType !== 'ITEM' || Boolean(d.scope.itemIds)) &&
      (d.scopeType !== 'BATCH' || Boolean(d.scope.batchIds)) &&
      (d.scopeType !== 'WAREHOUSE' || (!d.scope.locationIds && !d.scope.itemIds && !d.scope.batchIds)),
    { message: 'scopeType LOCATION/ITEM/BATCH cần scope.locationIds/itemIds/batchIds tương ứng; WAREHOUSE không có bộ lọc', path: ['scope'] },
  );
/** Một số đếm: theo lineId (dòng snapshot) hoặc theo key (item, location, lô) — key chưa có → dòng "hàng lạ". */
const stocktakeCount = z
  .strictObject({
    lineId: uuid.optional(),
    ...itemRef,
    locationId: uuid.nullable().optional(),
    batchId: uuid.optional(),
    /** Số đếm theo đơn vị cơ sở của item. */
    countedQuantity: nonNegativeDecimal,
    /** Item SERIAL/BATCH_SERIAL: toàn bộ serial đếm thấy tại key (thay thế lần đếm trước); số serial = countedQuantity. */
    serials: z.array(serialNumberSchema).max(10000).optional(),
    note: z.string().max(1000).optional(),
  })
  .refine((c) => Boolean(c.lineId) !== Boolean(c.itemId || c.externalProductId), { message: 'mỗi số đếm cần lineId hoặc (itemId | externalProductId), không cả hai' })
  .refine((c) => !c.lineId || (c.locationId === undefined && c.batchId === undefined), { message: 'lineId không dùng chung với locationId/batchId', path: ['lineId'] });
export const stocktakeCountsSchema = z.strictObject({ counts: z.array(stocktakeCount).min(1).max(500) });
export const completeStocktakeSchema = z.strictObject({
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  note: z.string().max(2000).optional(),
});
export const cancelStocktakeSchema = z.strictObject({ reason: z.string().trim().min(1).max(64).optional() });

export const reverseDocumentSchema = z.strictObject({
  reasonCode: z.string().trim().min(1).max(64),
  note: z.string().max(2000).optional(),
});

// ---------- Auth ----------
export const tokenRequestSchema = z.object({
  grant_type: z.literal('client_credentials'),
  client_id: z.string().min(1).max(64),
  client_secret: z.string().min(1).max(256),
  scope: z.string().max(1000).optional(),
});
export const scopeSchema = z.enum(SCOPES);

// ---------- Queries ----------
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

const isoDate = z.iso.datetime({ offset: true });
const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
export const warehouseListQuerySchema = paginationQuerySchema.extend({ status: z.enum(MASTER_STATUSES).optional() });
export const locationListQuerySchema = paginationQuerySchema.extend({
  status: z.enum(MASTER_STATUSES).optional(),
  parentLocationId: uuid.optional(),
  /** Chỉ location gốc (không có cha). */
  rootOnly: boolQuery.optional(),
  /** Location có path bắt đầu bằng chuỗi này (vd 'A/01'). */
  pathPrefix: z.string().trim().min(1).max(512).optional(),
});
export const itemListQuerySchema = paginationQuerySchema.extend({
  sku: z.string().max(64).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  externalProductId: externalId.optional(),
  status: z.enum(MASTER_STATUSES).optional(),
});
export const balanceQuerySchema = paginationQuerySchema.extend({
  warehouseId: uuid.optional(),
  itemId: uuid.optional(),
  externalProductId: externalId.optional(),
  batchId: uuid.optional(),
  locationId: uuid.optional(),
  includeZero: boolQuery.optional(),
});
export const ledgerQuerySchema = paginationQuerySchema.extend({
  warehouseId: uuid.optional(),
  itemId: uuid.optional(),
  externalProductId: externalId.optional(),
  batchId: uuid.optional(),
  locationId: uuid.optional(),
  documentType: z.enum(DOCUMENT_TYPES).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export const documentListQuerySchema = paginationQuerySchema.extend({
  type: z.enum(DOCUMENT_TYPES).optional(),
  externalRefType: z.string().max(64).optional(),
  externalRefId: externalId.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});

// ---------- Batches ----------
export const batchListQuerySchema = paginationQuerySchema.extend({
  itemId: uuid.optional(),
  externalProductId: externalId.optional(),
  batchNumber: z.string().trim().min(1).max(64).optional(),
  status: z.enum(BATCH_STATUSES).optional(),
  /** Lô có expires_on < ngày này (YYYY-MM-DD). */
  expiringBefore: isoDay.optional(),
});
export const batchHistoryQuerySchema = paginationQuerySchema.extend({ warehouseId: uuid.optional() });
export const updateBatchSchema = z.strictObject({
  version: z.number().int().positive(),
  status: z.enum(BATCH_STATUSES),
  reasonCode: z.string().trim().min(1).max(64).optional(),
  note: z.string().max(2000).optional(),
});

// ---------- Serials ----------
export const serialListQuerySchema = paginationQuerySchema.extend({
  itemId: uuid.optional(),
  externalProductId: externalId.optional(),
  serialNumber: serialNumberSchema.optional(),
  status: z.enum(SERIAL_STATUSES).optional(),
  warehouseId: uuid.optional(),
  locationId: uuid.optional(),
});
export const serialHistoryQuerySchema = paginationQuerySchema;

// ---------- Stocktakes ----------
export const stocktakeListQuerySchema = paginationQuerySchema.extend({
  warehouseId: uuid.optional(),
  status: z.enum(STOCKTAKE_STATUSES).optional(),
});

// ---------- Reservations ----------
export const reservationListQuerySchema = paginationQuerySchema.extend({
  status: z.enum(RESERVATION_STATUSES).optional(),
  warehouseId: uuid.optional(),
  externalRefType: z.string().max(64).optional(),
  externalRefId: externalId.optional(),
});

// ---------- Webhooks (P3-03) ----------
const webhookUrl = z.url({ protocol: /^https?$/, hostname: z.regexes.hostname }).max(2048);
const webhookEventTypes = z
  .array(z.string().trim().min(1).max(64).refine(isKnownEventPattern, 'event type không tồn tại (dùng tên event, "<prefix>.*" hoặc "*")'))
  .min(1)
  .max(50);
export const createWebhookSchema = z.strictObject({
  url: webhookUrl,
  eventTypes: webhookEventTypes,
  /** Bỏ qua/null = mọi kho app có quyền READ (kể cả kho được cấp sau). */
  warehouseIds: z.array(uuid).min(1).max(200).nullable().optional(),
  description: z.string().trim().max(200).optional(),
});
export const updateWebhookSchema = z.strictObject({
  version: z.number().int().positive(),
  url: webhookUrl.optional(),
  eventTypes: webhookEventTypes.optional(),
  warehouseIds: z.array(uuid).min(1).max(200).nullable().optional(),
  description: z.string().trim().max(200).nullable().optional(),
  /** DISABLED chỉ do hệ thống đặt (thất bại liên tiếp); bật lại bằng ACTIVE. */
  status: z.enum(['ACTIVE', 'PAUSED']).optional(),
  /** true → sinh secret mới (trả một lần trong response), secret cũ hết hiệu lực ngay. */
  rotateSecret: z.boolean().optional(),
});
export const webhookListQuerySchema = paginationQuerySchema.extend({ status: z.enum(WEBHOOK_STATUSES.filter((s) => s !== 'DELETED') as [string, ...string[]]).optional() });
export const webhookDeliveryListQuerySchema = paginationQuerySchema.extend({
  status: z.enum(WEBHOOK_DELIVERY_STATUSES).optional(),
  eventType: z.string().max(64).optional(),
});

export type CreateWarehouseInput = z.infer<typeof createWarehouseSchema>;
export type UpdateWarehouseInput = z.infer<typeof updateWarehouseSchema>;
export type CreateLocationInput = z.infer<typeof createLocationSchema>;
export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;
export type CreateUnitInput = z.infer<typeof createUnitSchema>;
export type CreateItemInput = z.infer<typeof createItemSchema>;
export type UpdateItemInput = z.infer<typeof updateItemSchema>;
export type StockImportInput = z.infer<typeof stockImportSchema>;
export type StockExportInput = z.infer<typeof stockExportSchema>;
export type StockTransferInput = z.infer<typeof stockTransferSchema>;
export type StockAdjustmentInput = z.infer<typeof stockAdjustmentSchema>;
export type AvailabilityInput = z.infer<typeof availabilitySchema>;
export type UpdateBatchInput = z.infer<typeof updateBatchSchema>;
export type BatchInput = z.infer<typeof batchInputSchema>;
export type CreateReservationInput = z.infer<typeof createReservationSchema>;
export type ReleaseReservationInput = z.infer<typeof releaseReservationSchema>;
export type ConfirmReservationInput = z.infer<typeof confirmReservationSchema>;
export type ReverseDocumentInput = z.infer<typeof reverseDocumentSchema>;
export type CreateStocktakeInput = z.infer<typeof createStocktakeSchema>;
export type StocktakeCountsInput = z.infer<typeof stocktakeCountsSchema>;
export type CompleteStocktakeInput = z.infer<typeof completeStocktakeSchema>;
export type CancelStocktakeInput = z.infer<typeof cancelStocktakeSchema>;
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;
export type UpdateWebhookInput = z.infer<typeof updateWebhookSchema>;
