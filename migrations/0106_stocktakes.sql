-- P2-08 Stocktaking: DRAFT → COUNTING (snapshot) → SUBMITTED → COMPLETED (STOCKTAKE_ADJUSTMENT) | CANCELLED
-- Chênh lệch = counted − system_at_snapshot, áp lên số dư hiện tại (movement sau snapshot giữ nguyên).
CREATE TABLE stocktakes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  stocktake_no varchar(32) NOT NULL,
  application_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  scope_type varchar(16) NOT NULL CHECK (scope_type IN ('WAREHOUSE','LOCATION','ITEM','BATCH')),
  -- { locationIds?, locationPaths?, itemIds?, batchIds? } — các bộ lọc AND với nhau; locationPaths gồm cả cây con
  scope jsonb NOT NULL DEFAULT '{}',
  status varchar(16) NOT NULL CHECK (status IN ('DRAFT','COUNTING','SUBMITTED','COMPLETED','CANCELLED')),
  freeze_mode varchar(16) NOT NULL DEFAULT 'NONE' CHECK (freeze_mode IN ('NONE','BLOCK_MOVEMENTS')),
  snapshot_at timestamptz,
  snapshot_seq bigint,
  adjustment_document_id uuid,
  cancelled_reason varchar(64),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  submitted_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  version int NOT NULL DEFAULT 1,
  CONSTRAINT stocktakes_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT stocktakes_no_uq UNIQUE (tenant_id, stocktake_no),
  FOREIGN KEY (application_id, tenant_id) REFERENCES application_tenants(application_id, tenant_id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, adjustment_document_id) REFERENCES inventory_documents(tenant_id, id),
  CONSTRAINT chk_stocktake_snapshot CHECK ((status <> 'DRAFT' OR snapshot_at IS NULL) AND (status IN ('DRAFT','CANCELLED') OR snapshot_at IS NOT NULL)),
  CONSTRAINT chk_stocktake_completed CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
  CONSTRAINT chk_stocktake_adjustment CHECK (adjustment_document_id IS NULL OR status = 'COMPLETED')
);
CREATE INDEX stocktakes_open_idx ON stocktakes (tenant_id, warehouse_id) WHERE status IN ('COUNTING','SUBMITTED');
CREATE INDEX stocktakes_list_idx ON stocktakes (tenant_id, warehouse_id, id);
CREATE TRIGGER stocktakes_touch BEFORE UPDATE ON stocktakes FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE stocktake_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  stocktake_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no > 0),
  warehouse_id uuid NOT NULL,
  location_id uuid,
  item_id uuid NOT NULL,
  batch_id uuid,
  -- true: dòng có từ snapshot; false: "hàng lạ" thêm khi đếm (system_quantity = 0)
  from_snapshot boolean NOT NULL,
  system_quantity numeric(20,6) NOT NULL CHECK (system_quantity >= 0),
  counted_quantity numeric(20,6) CHECK (counted_quantity >= 0),
  difference numeric(20,6) GENERATED ALWAYS AS (counted_quantity - system_quantity) STORED,
  counted_by varchar(128),
  counted_at timestamptz,
  note text,
  CONSTRAINT stocktake_lines_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT uq_stocktake_key UNIQUE NULLS NOT DISTINCT (stocktake_id, location_id, item_id, batch_id),
  CONSTRAINT stocktake_lines_no_uq UNIQUE (stocktake_id, line_no),
  FOREIGN KEY (tenant_id, stocktake_id) REFERENCES stocktakes(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id, location_id) REFERENCES warehouse_locations(tenant_id, warehouse_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, batch_id) REFERENCES inventory_batches(tenant_id, item_id, id)
);
CREATE INDEX stocktake_lines_stocktake_idx ON stocktake_lines (tenant_id, stocktake_id, line_no);

-- serial theo dòng: expected (có trong snapshot) × counted (đã đếm thấy) → FOUND / MISSING / UNEXPECTED
CREATE TABLE stocktake_line_serials (
  tenant_id uuid NOT NULL,
  stocktake_line_id uuid NOT NULL,
  serial_number varchar(128) NOT NULL,
  serial_id uuid,
  expected boolean NOT NULL,
  counted boolean NOT NULL DEFAULT false,
  result varchar(16) GENERATED ALWAYS AS (CASE WHEN expected AND counted THEN 'FOUND' WHEN expected THEN 'MISSING' WHEN counted THEN 'UNEXPECTED' END) STORED,
  PRIMARY KEY (stocktake_line_id, serial_number),
  CONSTRAINT chk_stocktake_serial_relevant CHECK (expected OR counted),
  FOREIGN KEY (tenant_id, stocktake_line_id) REFERENCES stocktake_lines(tenant_id, id),
  FOREIGN KEY (tenant_id, serial_id) REFERENCES inventory_serials(tenant_id, id)
);

ALTER TABLE inventory_documents
  ADD CONSTRAINT inventory_documents_stocktake_fk FOREIGN KEY (tenant_id, stocktake_id) REFERENCES stocktakes(tenant_id, id);
CREATE UNIQUE INDEX inventory_documents_single_stocktake_uq ON inventory_documents (tenant_id, stocktake_id) WHERE stocktake_id IS NOT NULL;
