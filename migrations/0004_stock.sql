-- Stock domain: chứng từ, ledger, số dư
CREATE TABLE document_sequences (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  prefix varchar(16) NOT NULL,
  period char(4) NOT NULL,
  next_value bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, prefix, period)
);

CREATE TABLE inventory_documents (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  document_no varchar(32) NOT NULL,
  document_type varchar(32) NOT NULL CHECK (document_type IN ('OPENING','RECEIPT','ISSUE','TRANSFER','ADJUSTMENT','DISPOSAL',
     'CUSTOMER_RETURN','SUPPLIER_RETURN','PRODUCTION_CONSUMPTION','PRODUCTION_OUTPUT','STOCKTAKE_ADJUSTMENT','RESERVATION_ISSUE','REVERSAL')),
  status varchar(16) NOT NULL CHECK (status IN ('DRAFT','POSTED','CANCELLED','REVERSED')),
  application_id uuid NOT NULL,
  source_warehouse_id uuid,
  target_warehouse_id uuid,
  supplier_id uuid,
  reason_code varchar(64),
  external_ref_type varchar(64),
  external_ref_id varchar(128),
  reversal_of_document_id uuid,
  reservation_id uuid,
  stocktake_id uuid,
  occurred_at timestamptz NOT NULL,
  posted_at timestamptz,
  note text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  version int NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_no),
  FOREIGN KEY (application_id, tenant_id) REFERENCES application_tenants(application_id, tenant_id),
  FOREIGN KEY (tenant_id, source_warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, target_warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_of_document_id) REFERENCES inventory_documents(tenant_id, id),
  CHECK ((status IN ('POSTED','REVERSED')) = (posted_at IS NOT NULL)),
  CHECK ((document_type = 'REVERSAL') = (reversal_of_document_id IS NOT NULL)),
  CHECK (document_type <> 'TRANSFER' OR (source_warehouse_id IS NOT NULL AND target_warehouse_id IS NOT NULL AND source_warehouse_id <> target_warehouse_id))
);
CREATE UNIQUE INDEX inventory_documents_single_reversal_uq ON inventory_documents (tenant_id, reversal_of_document_id) WHERE reversal_of_document_id IS NOT NULL;
CREATE INDEX inventory_documents_external_ref_idx ON inventory_documents (tenant_id, external_ref_type, external_ref_id);
CREATE INDEX inventory_documents_type_time_idx ON inventory_documents (tenant_id, document_type, occurred_at DESC);
CREATE TRIGGER inventory_documents_touch BEFORE UPDATE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE inventory_document_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  document_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no > 0),
  item_id uuid NOT NULL,
  external_product_id varchar(128),
  batch_id uuid,
  source_location_id uuid,
  target_location_id uuid,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  input_quantity numeric(20,6) NOT NULL CHECK (input_quantity > 0),
  input_unit_id uuid NOT NULL,
  conversion_factor numeric(30,12) NOT NULL CHECK (conversion_factor > 0),
  unit_cost numeric(20,6) CHECK (unit_cost >= 0),
  direction smallint CHECK (direction IN (-1, 1)),
  note text,
  UNIQUE (tenant_id, id),
  UNIQUE (document_id, line_no),
  FOREIGN KEY (tenant_id, document_id) REFERENCES inventory_documents(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, batch_id) REFERENCES inventory_batches(tenant_id, item_id, id),
  FOREIGN KEY (tenant_id, input_unit_id) REFERENCES units_of_measure(tenant_id, id)
);
CREATE INDEX inventory_document_lines_item_idx ON inventory_document_lines (tenant_id, item_id);

CREATE TABLE stock_balances (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  location_id uuid,
  item_id uuid NOT NULL,
  batch_id uuid,
  on_hand numeric(20,6) NOT NULL DEFAULT 0,
  reserved numeric(20,6) NOT NULL DEFAULT 0,
  last_movement_seq bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  CONSTRAINT uq_stock_key UNIQUE NULLS NOT DISTINCT (tenant_id, warehouse_id, location_id, item_id, batch_id),
  CONSTRAINT chk_stock_balance_non_negative CHECK (on_hand >= 0 AND reserved >= 0 AND reserved <= on_hand),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id, location_id) REFERENCES warehouse_locations(tenant_id, warehouse_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, batch_id) REFERENCES inventory_batches(tenant_id, item_id, id)
);
CREATE INDEX stock_balances_item_idx ON stock_balances (tenant_id, item_id, warehouse_id);
CREATE INDEX stock_balances_positive_idx ON stock_balances (tenant_id, warehouse_id) WHERE on_hand > 0;

CREATE TABLE stock_movements (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  tenant_id uuid NOT NULL,
  document_id uuid NOT NULL,
  document_line_id uuid NOT NULL,
  movement_type varchar(16) NOT NULL CHECK (movement_type IN ('IN','OUT','TRANSFER_OUT','TRANSFER_IN','ADJUST_IN','ADJUST_OUT','REVERSAL_IN','REVERSAL_OUT')),
  warehouse_id uuid NOT NULL,
  location_id uuid,
  item_id uuid NOT NULL,
  batch_id uuid,
  quantity numeric(20,6) NOT NULL CHECK (quantity <> 0),
  on_hand_before numeric(20,6) NOT NULL,
  on_hand_after numeric(20,6) NOT NULL,
  unit_cost numeric(20,6),
  reversal_of_movement_id uuid,
  application_id uuid NOT NULL,
  correlation_id varchar(64),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  UNIQUE (tenant_id, id),
  CHECK (on_hand_after = on_hand_before + quantity),
  CHECK ((movement_type IN ('IN','TRANSFER_IN','ADJUST_IN','REVERSAL_IN')) = (quantity > 0)),
  FOREIGN KEY (tenant_id, document_id) REFERENCES inventory_documents(tenant_id, id),
  FOREIGN KEY (tenant_id, document_line_id) REFERENCES inventory_document_lines(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id, location_id) REFERENCES warehouse_locations(tenant_id, warehouse_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, batch_id) REFERENCES inventory_batches(tenant_id, item_id, id),
  FOREIGN KEY (tenant_id, reversal_of_movement_id) REFERENCES stock_movements(tenant_id, id)
);
CREATE INDEX stock_movements_key_idx ON stock_movements (tenant_id, item_id, warehouse_id, seq);
CREATE INDEX stock_movements_document_idx ON stock_movements (tenant_id, document_id);
CREATE INDEX stock_movements_batch_idx ON stock_movements (tenant_id, batch_id, seq) WHERE batch_id IS NOT NULL;
CREATE INDEX stock_movements_time_idx ON stock_movements (tenant_id, occurred_at);
CREATE UNIQUE INDEX stock_movements_single_reversal_uq ON stock_movements (tenant_id, reversal_of_movement_id) WHERE reversal_of_movement_id IS NOT NULL;
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER stock_movements_no_truncate BEFORE TRUNCATE ON stock_movements FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
