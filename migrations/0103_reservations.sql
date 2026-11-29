-- P2-05 Reservation: giữ hàng phân bổ ngay tới stock key (lô) + serial; available = on_hand − reserved
CREATE TABLE stock_reservations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  application_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ACTIVE','CONFIRMED','RELEASED','EXPIRED')),
  expires_at timestamptz NOT NULL,
  external_ref_type varchar(64),
  external_ref_id varchar(128),
  confirmed_document_id uuid,
  released_reason varchar(64),
  closed_at timestamptz,
  note text,
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(metadata) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  version int NOT NULL DEFAULT 1,
  CONSTRAINT stock_reservations_tenant_id_uq UNIQUE (tenant_id, id),
  FOREIGN KEY (application_id, tenant_id) REFERENCES application_tenants(application_id, tenant_id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, confirmed_document_id) REFERENCES inventory_documents(tenant_id, id),
  CONSTRAINT chk_reservation_confirmed CHECK ((status = 'CONFIRMED') = (confirmed_document_id IS NOT NULL)),
  CONSTRAINT chk_reservation_closed CHECK ((status = 'ACTIVE') = (closed_at IS NULL)),
  CONSTRAINT chk_reservation_external_ref CHECK ((external_ref_type IS NULL) = (external_ref_id IS NULL))
);
CREATE INDEX stock_reservations_expiry_idx ON stock_reservations (expires_at) WHERE status = 'ACTIVE';
CREATE INDEX stock_reservations_external_ref_idx ON stock_reservations (tenant_id, external_ref_type, external_ref_id);
CREATE INDEX stock_reservations_app_idx ON stock_reservations (tenant_id, application_id, id);
CREATE TRIGGER stock_reservations_touch BEFORE UPDATE ON stock_reservations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- một dòng = một phân bổ tới stock key (balance); dòng client tách nhiều lô → nhiều hàng cùng line_no
CREATE TABLE stock_reservation_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no > 0),
  allocation_no int NOT NULL CHECK (allocation_no > 0),
  item_id uuid NOT NULL,
  external_product_id varchar(128),
  warehouse_id uuid NOT NULL,
  location_id uuid,
  batch_id uuid,
  balance_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  input_quantity numeric(20,6) NOT NULL CHECK (input_quantity > 0),
  input_unit_id uuid NOT NULL,
  conversion_factor numeric(30,12) NOT NULL CHECK (conversion_factor > 0),
  CONSTRAINT stock_reservation_lines_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT stock_reservation_lines_allocation_uq UNIQUE (reservation_id, line_no, allocation_no),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES stock_reservations(tenant_id, id),
  FOREIGN KEY (tenant_id, balance_id) REFERENCES stock_balances(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, batch_id) REFERENCES inventory_batches(tenant_id, item_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, input_unit_id) REFERENCES units_of_measure(tenant_id, id)
);
CREATE INDEX stock_reservation_lines_reservation_idx ON stock_reservation_lines (tenant_id, reservation_id);
CREATE INDEX stock_reservation_lines_balance_idx ON stock_reservation_lines (tenant_id, balance_id);

CREATE TABLE stock_reservation_serials (
  tenant_id uuid NOT NULL,
  reservation_line_id uuid NOT NULL,
  serial_id uuid NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (reservation_line_id, serial_id),
  FOREIGN KEY (tenant_id, reservation_line_id) REFERENCES stock_reservation_lines(tenant_id, id),
  FOREIGN KEY (tenant_id, serial_id) REFERENCES inventory_serials(tenant_id, id)
);
-- I-04 / case 9: một serial tối đa một reservation ACTIVE (bảo đảm cấp DB; khóa item + FOR UPDATE serial là bảo đảm cấp ứng dụng)
CREATE UNIQUE INDEX uq_serial_single_active_reservation ON stock_reservation_serials (serial_id) WHERE active;

ALTER TABLE inventory_serials
  ADD CONSTRAINT inventory_serials_reservation_fk FOREIGN KEY (tenant_id, current_reservation_id) REFERENCES stock_reservations(tenant_id, id);
ALTER TABLE inventory_documents
  ADD CONSTRAINT inventory_documents_reservation_fk FOREIGN KEY (tenant_id, reservation_id) REFERENCES stock_reservations(tenant_id, id);
CREATE UNIQUE INDEX inventory_documents_single_reservation_uq ON inventory_documents (tenant_id, reservation_id) WHERE reservation_id IS NOT NULL;
