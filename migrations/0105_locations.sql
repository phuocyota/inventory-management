-- P2-07 Warehouse locations: bảng warehouse_locations đã có từ 0003 (FK 3 cột với balances/movements/serials).
-- Bổ sung version (optimistic lock), metadata, created_by và index phục vụ cây location + tra tồn theo location.
ALTER TABLE warehouse_locations
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN created_by varchar(128),
  ADD COLUMN version int NOT NULL DEFAULT 1;

-- Chuyển nội kho giữa hai location (cùng warehouse): bỏ điều kiện source <> target của chứng từ TRANSFER.
-- Kiểm "mỗi dòng nguồn/đích khác location" nằm ở contract (stockTransferSchema).
ALTER TABLE inventory_documents DROP CONSTRAINT inventory_documents_check2;
ALTER TABLE inventory_documents ADD CONSTRAINT inventory_documents_transfer_warehouses_chk
  CHECK (document_type <> 'TRANSFER' OR (source_warehouse_id IS NOT NULL AND target_warehouse_id IS NOT NULL));

CREATE INDEX warehouse_locations_parent_idx ON warehouse_locations (tenant_id, warehouse_id, parent_location_id);
CREATE INDEX warehouse_locations_path_idx ON warehouse_locations (tenant_id, warehouse_id, path varchar_pattern_ops);
CREATE INDEX stock_balances_location_idx ON stock_balances (tenant_id, location_id) WHERE location_id IS NOT NULL;
CREATE INDEX inventory_serials_location_idx ON inventory_serials (tenant_id, location_id) WHERE location_id IS NOT NULL;
