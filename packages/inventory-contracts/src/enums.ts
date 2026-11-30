export const TRACKING_TYPES = ['QUANTITY', 'BATCH', 'SERIAL', 'BATCH_SERIAL'] as const;
export type TrackingType = (typeof TRACKING_TYPES)[number];

export const BATCH_STATUSES = ['ACTIVE', 'QUARANTINE', 'RECALLED', 'CLOSED'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

export const SERIAL_STATUSES = ['REGISTERED', 'IN_STOCK', 'RESERVED', 'IN_TRANSIT', 'ISSUED', 'LOST', 'DAMAGED', 'DISPOSED', 'QUARANTINE'] as const;
export type SerialStatus = (typeof SERIAL_STATUSES)[number];
/** Trạng thái đích của serial khi điều chỉnh giảm. */
export const SERIAL_ADJUSTMENT_STATUSES = ['LOST', 'DAMAGED'] as const;
export const SERIAL_UNIQUENESS_SCOPES = ['ITEM', 'TENANT'] as const;
export type SerialUniquenessScope = (typeof SERIAL_UNIQUENESS_SCOPES)[number];

export const RESERVATION_STATUSES = ['ACTIVE', 'CONFIRMED', 'RELEASED', 'EXPIRED'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export const STOCKTAKE_STATUSES = ['DRAFT', 'COUNTING', 'SUBMITTED', 'COMPLETED', 'CANCELLED'] as const;
export type StocktakeStatus = (typeof STOCKTAKE_STATUSES)[number];
/** Phạm vi kiểm kê (P2-08). SERIAL (kiểm theo danh sách serial) chưa hỗ trợ. */
export const STOCKTAKE_SCOPE_TYPES = ['WAREHOUSE', 'LOCATION', 'ITEM', 'BATCH'] as const;
export type StocktakeScopeType = (typeof STOCKTAKE_SCOPE_TYPES)[number];
export const STOCKTAKE_FREEZE_MODES = ['NONE', 'BLOCK_MOVEMENTS'] as const;
export type StocktakeFreezeMode = (typeof STOCKTAKE_FREEZE_MODES)[number];

/** P3-03. DELETED = đã xóa (ẩn khỏi API, giữ lại cho lịch sử delivery). */
export const WEBHOOK_STATUSES = ['ACTIVE', 'PAUSED', 'DISABLED', 'DELETED'] as const;
export type WebhookStatus = (typeof WEBHOOK_STATUSES)[number];
export const WEBHOOK_DELIVERY_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED', 'DEAD'] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export const ALLOCATION_STRATEGIES = ['FIFO', 'FEFO', 'MANUAL'] as const;
export type AllocationStrategyName = (typeof ALLOCATION_STRATEGIES)[number];

export const WAREHOUSE_TYPES = ['CENTRAL', 'BRANCH', 'STORE', 'VENDING_MACHINE', 'TRANSIT', 'VIRTUAL'] as const;
export type WarehouseType = (typeof WAREHOUSE_TYPES)[number];

export const LOCATION_TYPES = ['ZONE', 'AISLE', 'RACK', 'SHELF', 'BIN', 'SLOT'] as const;
export type LocationType = (typeof LOCATION_TYPES)[number];

export const MASTER_STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED'] as const;
export type MasterStatus = (typeof MASTER_STATUSES)[number];

export const UNIT_DIMENSIONS = ['COUNT', 'MASS', 'VOLUME', 'LENGTH', 'AREA', 'PACKAGING', 'OTHER'] as const;
export type UnitDimension = (typeof UNIT_DIMENSIONS)[number];

export const IMPORT_DOCUMENT_TYPES = ['RECEIPT', 'OPENING', 'CUSTOMER_RETURN', 'PRODUCTION_OUTPUT'] as const;
export const EXPORT_DOCUMENT_TYPES = ['ISSUE', 'DISPOSAL', 'SUPPLIER_RETURN', 'PRODUCTION_CONSUMPTION'] as const;
export const DOCUMENT_TYPES = [
  ...IMPORT_DOCUMENT_TYPES,
  ...EXPORT_DOCUMENT_TYPES,
  'TRANSFER',
  'ADJUSTMENT',
  'STOCKTAKE_ADJUSTMENT',
  'RESERVATION_ISSUE',
  'REVERSAL',
] as const;
export type ImportDocumentType = (typeof IMPORT_DOCUMENT_TYPES)[number];
export type ExportDocumentType = (typeof EXPORT_DOCUMENT_TYPES)[number];
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const DOCUMENT_STATUSES = ['DRAFT', 'POSTED', 'CANCELLED', 'REVERSED'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const MOVEMENT_TYPES = [
  'IN',
  'OUT',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'ADJUST_IN',
  'ADJUST_OUT',
  'REVERSAL_IN',
  'REVERSAL_OUT',
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const WAREHOUSE_PERMISSIONS = ['READ', 'WRITE', 'RESERVE', 'STOCKTAKE'] as const;
export type WarehousePermission = (typeof WAREHOUSE_PERMISSIONS)[number];

export const SCOPES = [
  'warehouse:read',
  'warehouse:write',
  'item:read',
  'item:write',
  'stock:read',
  'stock:write',
  'reservation:write',
  'stocktake:write',
  'ledger:read',
  'webhook:manage',
] as const;
export type Scope = (typeof SCOPES)[number];

/** Prefix số chứng từ theo loại. */
export const DOCUMENT_NUMBER_PREFIX: Record<DocumentType, string> = {
  RECEIPT: 'RC',
  OPENING: 'OP',
  CUSTOMER_RETURN: 'CR',
  PRODUCTION_OUTPUT: 'PO',
  ISSUE: 'IS',
  DISPOSAL: 'DP',
  SUPPLIER_RETURN: 'SR',
  PRODUCTION_CONSUMPTION: 'PC',
  TRANSFER: 'TR',
  ADJUSTMENT: 'AD',
  STOCKTAKE_ADJUSTMENT: 'SA',
  RESERVATION_ISSUE: 'RI',
  REVERSAL: 'RV',
};
