import type { ColumnType, Generated } from 'kysely';

/** Giá trị DB có default: có thể bỏ khi insert. */
type Opt<T> = ColumnType<T, T | undefined, T>;
type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;
type Ts = ColumnType<Date, Date | string | undefined, Date | string>;
type TsNullable = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
/** numeric → chuỗi (pg trả string, không mất chính xác). */
type Num = ColumnType<string, string, string>;
type NumOpt = ColumnType<string, string | undefined, string>;
type NumNullable = ColumnType<string | null, string | null | undefined, string | null>;
/** jsonb: ghi bằng JSON.stringify để tránh pg đổi mảng JS thành mảng Postgres. */
type Json = ColumnType<unknown, string | undefined, string>;
type JsonNullable = ColumnType<unknown, string | null | undefined, string | null>;
/** bigint identity: pg trả chuỗi. */
type Identity = ColumnType<string, never, never>;

export interface TenantsTable {
  id: string;
  code: string;
  name: string;
  status: Opt<string>;
  timezone: Opt<string>;
  settings: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface ApplicationsTable {
  id: string;
  code: string;
  name: string;
  status: Opt<string>;
  rate_limit_per_minute: Opt<number>;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface ApplicationTenantsTable {
  application_id: string;
  tenant_id: string;
  status: Opt<string>;
  allowed_scopes: string[];
  all_warehouses: Opt<boolean>;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
}

export interface ApiCredentialsTable {
  id: string;
  application_id: string;
  client_id: string;
  secret_hash: string;
  secret_hint: string;
  scopes: string[];
  status: Opt<string>;
  expires_at: TsNullable;
  rotated_from_id: Nullable<string>;
  last_used_at: TsNullable;
  created_at: Ts;
  revoked_at: TsNullable;
  revoked_by: Nullable<string>;
}

export interface UnitsTable {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  dimension: string;
  factor_to_dimension_base: Num;
  allows_fraction: Opt<boolean>;
  status: Opt<string>;
  created_at: Ts;
  updated_at: Ts;
}

export interface WarehousesTable {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  warehouse_type: string;
  parent_warehouse_id: Nullable<string>;
  negative_stock_policy: Opt<string>;
  location_required: Opt<boolean>;
  status: Opt<string>;
  address: JsonNullable;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface WarehouseLocationsTable {
  id: string;
  tenant_id: string;
  warehouse_id: string;
  parent_location_id: Nullable<string>;
  code: string;
  name: Nullable<string>;
  location_type: string;
  path: string;
  is_pickable: Opt<boolean>;
  status: Opt<string>;
  metadata: Json;
  created_by: Nullable<string>;
  version: Opt<number>;
  created_at: Ts;
  updated_at: Ts;
}

export interface WarehouseAccessGrantsTable {
  tenant_id: string;
  application_id: string;
  warehouse_id: string;
  permissions: string[];
  created_at: Ts;
  created_by: Nullable<string>;
}

export interface SuppliersTable {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  external_ref: Nullable<string>;
  status: Opt<string>;
  created_at: Ts;
  updated_at: Ts;
}

export interface InventoryItemsTable {
  id: string;
  tenant_id: string;
  sku: string;
  name: string;
  description: Nullable<string>;
  base_unit_id: string;
  tracking_type: string;
  serial_uniqueness_scope: Opt<string>;
  allocation_strategy: Opt<string>;
  require_expiry_date: Opt<boolean>;
  default_shelf_life_days: Nullable<number>;
  low_stock_threshold: NumNullable;
  status: Opt<string>;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface ItemUnitConversionsTable {
  id: string;
  tenant_id: string;
  item_id: string;
  unit_id: string;
  factor_to_base: Num;
  status: Opt<string>;
  created_at: Ts;
  created_by: Nullable<string>;
}

export interface ExternalProductMappingsTable {
  id: string;
  tenant_id: string;
  application_id: string;
  external_product_id: string;
  external_sku: Nullable<string>;
  item_id: string;
  default_unit_id: Nullable<string>;
  status: Opt<string>;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
}

export interface ItemWarehouseSettingsTable {
  tenant_id: string;
  item_id: string;
  warehouse_id: string;
  low_stock_threshold: NumNullable;
  updated_at: Ts;
  updated_by: Nullable<string>;
}

export interface InventoryBatchesTable {
  id: string;
  tenant_id: string;
  item_id: string;
  batch_number: string;
  /** date → chuỗi YYYY-MM-DD (type parser 1082). */
  manufactured_on: Nullable<string>;
  expires_on: Nullable<string>;
  supplier_id: Nullable<string>;
  status: Opt<string>;
  first_received_at: TsNullable;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface BatchExpiryNotificationsTable {
  tenant_id: string;
  batch_id: string;
  expires_on: string;
  detected_on: string;
  event_emitted: boolean;
  created_at: Ts;
}

export interface DocumentSequencesTable {
  tenant_id: string;
  prefix: string;
  period: string;
  next_value: ColumnType<string, number | undefined, number>;
}

export interface InventoryDocumentsTable {
  id: string;
  tenant_id: string;
  document_no: string;
  document_type: string;
  status: string;
  application_id: string;
  source_warehouse_id: Nullable<string>;
  target_warehouse_id: Nullable<string>;
  supplier_id: Nullable<string>;
  reason_code: Nullable<string>;
  external_ref_type: Nullable<string>;
  external_ref_id: Nullable<string>;
  reversal_of_document_id: Nullable<string>;
  reservation_id: Nullable<string>;
  stocktake_id: Nullable<string>;
  occurred_at: Ts;
  posted_at: TsNullable;
  note: Nullable<string>;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface InventoryDocumentLinesTable {
  id: string;
  tenant_id: string;
  document_id: string;
  line_no: number;
  item_id: string;
  external_product_id: Nullable<string>;
  batch_id: Nullable<string>;
  source_location_id: Nullable<string>;
  target_location_id: Nullable<string>;
  quantity: Num;
  input_quantity: Num;
  input_unit_id: string;
  conversion_factor: Num;
  unit_cost: NumNullable;
  direction: Nullable<number>;
  note: Nullable<string>;
}

export interface StockBalancesTable {
  id: string;
  tenant_id: string;
  warehouse_id: string;
  location_id: Nullable<string>;
  item_id: string;
  batch_id: Nullable<string>;
  on_hand: NumOpt;
  reserved: NumOpt;
  last_movement_seq: Nullable<string>;
  updated_at: Ts;
  version: ColumnType<string, string | undefined, string>;
}

export interface StockMovementsTable {
  id: string;
  seq: Identity;
  tenant_id: string;
  document_id: string;
  document_line_id: string;
  movement_type: string;
  warehouse_id: string;
  location_id: Nullable<string>;
  item_id: string;
  batch_id: Nullable<string>;
  quantity: Num;
  on_hand_before: Num;
  on_hand_after: Num;
  unit_cost: NumNullable;
  reversal_of_movement_id: Nullable<string>;
  application_id: string;
  correlation_id: Nullable<string>;
  occurred_at: Ts;
  created_at: Ts;
  created_by: Nullable<string>;
}

export interface InventorySerialsTable {
  id: string;
  tenant_id: string;
  item_id: string;
  batch_id: Nullable<string>;
  serial_number: string;
  uniqueness_scope: string;
  status: string;
  warehouse_id: Nullable<string>;
  location_id: Nullable<string>;
  current_reservation_id: Nullable<string>;
  last_movement_id: Nullable<string>;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  version: Opt<number>;
}

export interface StockMovementSerialsTable {
  tenant_id: string;
  movement_id: string;
  serial_id: string;
  from_status: Nullable<string>;
  to_status: string;
}

export interface InventoryDocumentLineSerialsTable {
  tenant_id: string;
  document_line_id: string;
  serial_id: string;
}

export interface StockReservationsTable {
  id: string;
  tenant_id: string;
  application_id: string;
  warehouse_id: string;
  status: string;
  expires_at: Ts;
  external_ref_type: Nullable<string>;
  external_ref_id: Nullable<string>;
  confirmed_document_id: Nullable<string>;
  released_reason: Nullable<string>;
  closed_at: TsNullable;
  note: Nullable<string>;
  metadata: Json;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  version: Opt<number>;
}

export interface StockReservationLinesTable {
  id: string;
  tenant_id: string;
  reservation_id: string;
  line_no: number;
  /** Thứ tự phân bổ trong dòng (1..n). */
  allocation_no: number;
  item_id: string;
  external_product_id: Nullable<string>;
  warehouse_id: string;
  location_id: Nullable<string>;
  batch_id: Nullable<string>;
  balance_id: string;
  quantity: Num;
  input_quantity: Num;
  input_unit_id: string;
  conversion_factor: Num;
}

export interface StockReservationSerialsTable {
  tenant_id: string;
  reservation_line_id: string;
  serial_id: string;
  active: Opt<boolean>;
}

export interface StocktakesTable {
  id: string;
  tenant_id: string;
  stocktake_no: string;
  application_id: string;
  warehouse_id: string;
  scope_type: string;
  scope: Json;
  status: string;
  freeze_mode: Opt<string>;
  snapshot_at: TsNullable;
  snapshot_seq: Nullable<string>;
  adjustment_document_id: Nullable<string>;
  cancelled_reason: Nullable<string>;
  note: Nullable<string>;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  submitted_at: TsNullable;
  completed_at: TsNullable;
  cancelled_at: TsNullable;
  version: Opt<number>;
}

export interface StocktakeLinesTable {
  id: string;
  tenant_id: string;
  stocktake_id: string;
  line_no: number;
  warehouse_id: string;
  location_id: Nullable<string>;
  item_id: string;
  batch_id: Nullable<string>;
  from_snapshot: boolean;
  system_quantity: Num;
  counted_quantity: NumNullable;
  difference: ColumnType<string | null, never, never>;
  counted_by: Nullable<string>;
  counted_at: TsNullable;
  note: Nullable<string>;
}

export interface StocktakeLineSerialsTable {
  tenant_id: string;
  stocktake_line_id: string;
  serial_number: string;
  serial_id: Nullable<string>;
  expected: boolean;
  counted: Opt<boolean>;
  result: ColumnType<string, never, never>;
}

export interface AuditLogsTable {
  id: string;
  seq: Identity;
  tenant_id: Nullable<string>;
  application_id: Nullable<string>;
  credential_id: Nullable<string>;
  actor: Nullable<string>;
  action: string;
  resource_type: string;
  resource_id: Nullable<string>;
  request_id: Nullable<string>;
  ip: Nullable<string>;
  user_agent: Nullable<string>;
  changes: JsonNullable;
  created_at: Ts;
}

export interface IdempotencyKeysTable {
  application_id: string;
  idempotency_key: string;
  tenant_id: string;
  request_method: string;
  request_path: string;
  request_hash: string;
  response_status: number;
  response_body: Json;
  resource_type: Nullable<string>;
  resource_id: Nullable<string>;
  created_at: Ts;
  expires_at: Ts;
}

export interface OutboxEventsTable {
  id: string;
  seq: Identity;
  tenant_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Json;
  correlation_id: Nullable<string>;
  occurred_at: Ts;
  status: Opt<string>;
  processed_at: TsNullable;
  created_at: Ts;
}

export interface WebhookSubscriptionsTable {
  id: string;
  tenant_id: string;
  application_id: string;
  url: string;
  description: Nullable<string>;
  event_types: string[];
  warehouse_ids: Nullable<string[]>;
  secret_ciphertext: Buffer;
  secret_key_version: number;
  secret_hint: string;
  status: Opt<string>;
  disabled_reason: Nullable<string>;
  consecutive_failures: Opt<number>;
  last_success_at: TsNullable;
  last_failure_at: TsNullable;
  created_at: Ts;
  updated_at: Ts;
  created_by: Nullable<string>;
  deleted_at: TsNullable;
  version: Opt<number>;
}

export interface WebhookDeliveriesTable {
  id: string;
  tenant_id: string;
  subscription_id: string;
  event_id: string;
  event_type: string;
  status: Opt<string>;
  attempt_count: Opt<number>;
  next_attempt_at: Ts;
  last_attempt_at: TsNullable;
  last_response_status: Nullable<number>;
  last_error: Nullable<string>;
  last_duration_ms: Nullable<number>;
  succeeded_at: TsNullable;
  replay_count: Opt<number>;
  created_at: Ts;
  updated_at: Ts;
}

export interface ReconciliationRunsTable {
  id: string;
  tenant_id: Nullable<string>;
  started_at: Ts;
  finished_at: TsNullable;
  status: string;
  checked_keys: ColumnType<string, number | undefined, number>;
  issue_count: Opt<number>;
  error: Nullable<string>;
}

export interface ReconciliationIssuesTable {
  id: string;
  run_id: string;
  tenant_id: string;
  issue_type: string;
  balance_id: Nullable<string>;
  item_id: Nullable<string>;
  warehouse_id: Nullable<string>;
  batch_id: Nullable<string>;
  serial_id: Nullable<string>;
  expected: NumNullable;
  actual: NumNullable;
  details: JsonNullable;
  resolved_at: TsNullable;
  resolution_document_id: Nullable<string>;
  resolution_note: Nullable<string>;
  created_at: Ts;
}

export interface SchemaMigrationsTable {
  version: string;
  checksum: string;
  applied_at: Generated<Date>;
}

export interface DB {
  tenants: TenantsTable;
  applications: ApplicationsTable;
  application_tenants: ApplicationTenantsTable;
  api_credentials: ApiCredentialsTable;
  units_of_measure: UnitsTable;
  warehouses: WarehousesTable;
  warehouse_locations: WarehouseLocationsTable;
  warehouse_access_grants: WarehouseAccessGrantsTable;
  suppliers: SuppliersTable;
  inventory_items: InventoryItemsTable;
  item_unit_conversions: ItemUnitConversionsTable;
  external_product_mappings: ExternalProductMappingsTable;
  item_warehouse_settings: ItemWarehouseSettingsTable;
  inventory_batches: InventoryBatchesTable;
  batch_expiry_notifications: BatchExpiryNotificationsTable;
  document_sequences: DocumentSequencesTable;
  inventory_documents: InventoryDocumentsTable;
  inventory_document_lines: InventoryDocumentLinesTable;
  stock_balances: StockBalancesTable;
  stock_movements: StockMovementsTable;
  inventory_serials: InventorySerialsTable;
  stock_movement_serials: StockMovementSerialsTable;
  inventory_document_line_serials: InventoryDocumentLineSerialsTable;
  stock_reservations: StockReservationsTable;
  stock_reservation_lines: StockReservationLinesTable;
  stock_reservation_serials: StockReservationSerialsTable;
  stocktakes: StocktakesTable;
  stocktake_lines: StocktakeLinesTable;
  stocktake_line_serials: StocktakeLineSerialsTable;
  audit_logs: AuditLogsTable;
  idempotency_keys: IdempotencyKeysTable;
  outbox_events: OutboxEventsTable;
  webhook_subscriptions: WebhookSubscriptionsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  reconciliation_runs: ReconciliationRunsTable;
  reconciliation_issues: ReconciliationIssuesTable;
  schema_migrations: SchemaMigrationsTable;
}
