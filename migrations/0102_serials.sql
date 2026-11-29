-- P2-03 Serial: trạng thái hiện tại từng đơn vị (projection) + lịch sử theo movement (append-only) + serial theo dòng chứng từ
CREATE TABLE inventory_serials (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  batch_id uuid,
  serial_number varchar(128) NOT NULL CHECK (btrim(serial_number) = serial_number AND serial_number <> ''),
  uniqueness_scope varchar(8) NOT NULL CHECK (uniqueness_scope IN ('ITEM','TENANT')),
  status varchar(16) NOT NULL CHECK (status IN ('REGISTERED','IN_STOCK','RESERVED','IN_TRANSIT','ISSUED','LOST','DAMAGED','DISPOSED','QUARANTINE')),
  warehouse_id uuid,
  location_id uuid,
  current_reservation_id uuid,
  last_movement_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(metadata) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  CONSTRAINT inventory_serials_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT inventory_serials_item_serial_uq UNIQUE (tenant_id, item_id, serial_number),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, batch_id) REFERENCES inventory_batches(tenant_id, item_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id, location_id) REFERENCES warehouse_locations(tenant_id, warehouse_id, id),
  FOREIGN KEY (tenant_id, last_movement_id) REFERENCES stock_movements(tenant_id, id),
  CONSTRAINT chk_serial_located CHECK ((status IN ('IN_STOCK','RESERVED','QUARANTINE')) = (warehouse_id IS NOT NULL)),
  CONSTRAINT chk_serial_reserved CHECK ((status = 'RESERVED') = (current_reservation_id IS NOT NULL)),
  CONSTRAINT chk_serial_location_needs_warehouse CHECK (location_id IS NULL OR warehouse_id IS NOT NULL)
);
-- I-02 phạm vi TENANT: unique toàn tenant (giữa các serial phạm vi TENANT)
CREATE UNIQUE INDEX inventory_serials_tenant_scope_uq ON inventory_serials (tenant_id, serial_number) WHERE uniqueness_scope = 'TENANT';
CREATE INDEX inventory_serials_number_idx ON inventory_serials (tenant_id, serial_number);
CREATE INDEX inventory_serials_stock_idx ON inventory_serials (tenant_id, item_id, warehouse_id, status);
CREATE TRIGGER inventory_serials_touch BEFORE UPDATE ON inventory_serials FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE stock_movement_serials (
  tenant_id uuid NOT NULL,
  movement_id uuid NOT NULL,
  serial_id uuid NOT NULL,
  from_status varchar(16) CHECK (from_status IN ('REGISTERED','IN_STOCK','RESERVED','IN_TRANSIT','ISSUED','LOST','DAMAGED','DISPOSED','QUARANTINE')),
  to_status varchar(16) NOT NULL CHECK (to_status IN ('REGISTERED','IN_STOCK','RESERVED','IN_TRANSIT','ISSUED','LOST','DAMAGED','DISPOSED','QUARANTINE')),
  PRIMARY KEY (movement_id, serial_id),
  FOREIGN KEY (tenant_id, movement_id) REFERENCES stock_movements(tenant_id, id),
  FOREIGN KEY (tenant_id, serial_id) REFERENCES inventory_serials(tenant_id, id)
);
CREATE INDEX stock_movement_serials_serial_idx ON stock_movement_serials (tenant_id, serial_id);
CREATE TRIGGER stock_movement_serials_append_only BEFORE UPDATE OR DELETE ON stock_movement_serials FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER stock_movement_serials_no_truncate BEFORE TRUNCATE ON stock_movement_serials FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

CREATE TABLE inventory_document_line_serials (
  tenant_id uuid NOT NULL,
  document_line_id uuid NOT NULL,
  serial_id uuid NOT NULL,
  PRIMARY KEY (document_line_id, serial_id),
  FOREIGN KEY (tenant_id, document_line_id) REFERENCES inventory_document_lines(tenant_id, id),
  FOREIGN KEY (tenant_id, serial_id) REFERENCES inventory_serials(tenant_id, id)
);
CREATE INDEX inventory_document_line_serials_serial_idx ON inventory_document_line_serials (tenant_id, serial_id);
CREATE TRIGGER inventory_document_line_serials_append_only BEFORE UPDATE OR DELETE ON inventory_document_line_serials FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
