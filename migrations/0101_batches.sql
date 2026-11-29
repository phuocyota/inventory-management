-- P2-01 Batch: optimistic lock cho đổi trạng thái lô + index phục vụ FEFO / tra cứu hạn
ALTER TABLE inventory_batches ADD COLUMN version int NOT NULL DEFAULT 1;
CREATE INDEX inventory_batches_expiry_idx ON inventory_batches (tenant_id, item_id, expires_on) WHERE status = 'ACTIVE';
CREATE INDEX stock_balances_batch_idx ON stock_balances (tenant_id, batch_id) WHERE batch_id IS NOT NULL;
