-- Catalog + Warehouse domain
CREATE TABLE units_of_measure (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code varchar(32) NOT NULL,
  name varchar(100) NOT NULL,
  dimension varchar(16) NOT NULL CHECK (dimension IN ('COUNT','MASS','VOLUME','LENGTH','AREA','PACKAGING','OTHER')),
  factor_to_dimension_base numeric(30,12) NOT NULL CHECK (factor_to_dimension_base > 0),
  allows_fraction boolean NOT NULL DEFAULT true,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE warehouses (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code varchar(64) NOT NULL,
  name varchar(255) NOT NULL,
  warehouse_type varchar(24) NOT NULL CHECK (warehouse_type IN ('CENTRAL','BRANCH','STORE','VENDING_MACHINE','TRANSIT','VIRTUAL')),
  parent_warehouse_id uuid,
  negative_stock_policy varchar(8) NOT NULL DEFAULT 'DENY' CHECK (negative_stock_policy IN ('DENY')),
  location_required boolean NOT NULL DEFAULT false,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE','ARCHIVED')),
  address jsonb,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  version int NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, parent_warehouse_id) REFERENCES warehouses(tenant_id, id)
);

CREATE TABLE warehouse_locations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  parent_location_id uuid,
  code varchar(64) NOT NULL,
  name varchar(255),
  location_type varchar(16) NOT NULL CHECK (location_type IN ('ZONE','AISLE','RACK','SHELF','BIN','SLOT')),
  path varchar(512) NOT NULL,
  is_pickable boolean NOT NULL DEFAULT true,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, warehouse_id, id),
  UNIQUE (tenant_id, warehouse_id, code),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id, parent_location_id) REFERENCES warehouse_locations(tenant_id, warehouse_id, id)
);

CREATE TABLE warehouse_access_grants (
  tenant_id uuid NOT NULL,
  application_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  permissions text[] NOT NULL CHECK (permissions <@ ARRAY['READ','WRITE','RESERVE','STOCKTAKE']::text[] AND cardinality(permissions) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  PRIMARY KEY (tenant_id, application_id, warehouse_id),
  FOREIGN KEY (application_id, tenant_id) REFERENCES application_tenants(application_id, tenant_id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id)
);

CREATE TABLE suppliers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code varchar(64) NOT NULL,
  name varchar(255) NOT NULL,
  external_ref varchar(128),
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE inventory_items (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  sku varchar(64) NOT NULL,
  name varchar(255) NOT NULL,
  description text,
  base_unit_id uuid NOT NULL,
  tracking_type varchar(16) NOT NULL CHECK (tracking_type IN ('QUANTITY','BATCH','SERIAL','BATCH_SERIAL')),
  serial_uniqueness_scope varchar(8) NOT NULL DEFAULT 'ITEM' CHECK (serial_uniqueness_scope IN ('ITEM','TENANT')),
  allocation_strategy varchar(8) NOT NULL DEFAULT 'FEFO' CHECK (allocation_strategy IN ('FIFO','FEFO','MANUAL')),
  require_expiry_date boolean NOT NULL DEFAULT false,
  default_shelf_life_days int CHECK (default_shelf_life_days > 0),
  low_stock_threshold numeric(20,6) CHECK (low_stock_threshold >= 0),
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE','ARCHIVED')),
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(metadata) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  version int NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sku),
  FOREIGN KEY (tenant_id, base_unit_id) REFERENCES units_of_measure(tenant_id, id)
);
CREATE INDEX inventory_items_status_idx ON inventory_items (tenant_id, status);
CREATE INDEX inventory_items_name_trgm_idx ON inventory_items USING gin (name gin_trgm_ops);

CREATE TABLE item_unit_conversions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  factor_to_base numeric(30,12) NOT NULL CHECK (factor_to_base > 0),
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES units_of_measure(tenant_id, id)
);
CREATE UNIQUE INDEX item_unit_conversions_active_uq ON item_unit_conversions (tenant_id, item_id, unit_id) WHERE status = 'ACTIVE';

CREATE TABLE external_product_mappings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  application_id uuid NOT NULL,
  external_product_id varchar(128) NOT NULL,
  external_sku varchar(128),
  item_id uuid NOT NULL,
  default_unit_id uuid,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (application_id, tenant_id) REFERENCES application_tenants(application_id, tenant_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, default_unit_id) REFERENCES units_of_measure(tenant_id, id)
);
-- một external product id (ACTIVE) của một app trỏ tới đúng một item
CREATE UNIQUE INDEX external_product_mappings_active_uq
  ON external_product_mappings (tenant_id, application_id, external_product_id) WHERE status = 'ACTIVE';
CREATE INDEX external_product_mappings_item_idx ON external_product_mappings (tenant_id, item_id);

CREATE TABLE item_warehouse_settings (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  low_stock_threshold numeric(20,6) CHECK (low_stock_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by varchar(128),
  PRIMARY KEY (tenant_id, item_id, warehouse_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id)
);

CREATE TABLE inventory_batches (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  batch_number varchar(64) NOT NULL,
  manufactured_on date,
  expires_on date,
  supplier_id uuid,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','QUARANTINE','RECALLED','CLOSED')),
  first_received_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, item_id, id),
  UNIQUE (tenant_id, item_id, batch_number),
  CHECK (manufactured_on IS NULL OR expires_on IS NULL OR manufactured_on <= expires_on),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_items(tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id)
);

CREATE TRIGGER units_touch BEFORE UPDATE ON units_of_measure FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER warehouses_touch BEFORE UPDATE ON warehouses FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER warehouse_locations_touch BEFORE UPDATE ON warehouse_locations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER suppliers_touch BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER inventory_items_touch BEFORE UPDATE ON inventory_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER mappings_touch BEFORE UPDATE ON external_product_mappings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER batches_touch BEFORE UPDATE ON inventory_batches FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
