-- P2-09 Batch expiry job: đánh dấu lô đã được xử lý hết hạn ⇒ inventory.batch.expired phát tối đa 1 lần/lô.
-- Bảng riêng (không thêm cột vào inventory_batches) để không đụng version/updated_at của lô (metadata lô bất biến, BR-06).
-- PK (tenant_id, batch_id) + INSERT … ON CONFLICT DO NOTHING là cơ chế chống trùng giữa nhiều worker.
CREATE TABLE batch_expiry_notifications (
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  expires_on date NOT NULL,
  -- ngày (theo timezone tenant) mà job phát hiện lô đã hết hạn
  detected_on date NOT NULL,
  -- false: lô hết hạn nhưng không còn tồn/giữ ở kho nào → chỉ đánh dấu, không phát event
  event_emitted boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, batch_id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES inventory_batches(tenant_id, id),
  CHECK (expires_on < detected_on)
);
-- quét lô hết hạn chưa xử lý theo tenant
CREATE INDEX inventory_batches_expires_on_idx ON inventory_batches (tenant_id, expires_on) WHERE expires_on IS NOT NULL AND status <> 'CLOSED';
