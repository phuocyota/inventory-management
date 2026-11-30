-- P3-03: webhook subscriptions + deliveries (dispatcher đọc outbox_events FOR UPDATE SKIP LOCKED)
CREATE TABLE webhook_subscriptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  application_id uuid NOT NULL,
  -- https bắt buộc ở tầng ứng dụng; http chỉ khi WEBHOOK_ALLOW_HTTP (dev / mạng nội bộ)
  url varchar(2048) NOT NULL CHECK (url ~ '^https?://'),
  description varchar(200),
  -- tên event hoặc wildcard 'inventory.stock.*' / '*'
  event_types text[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 50),
  -- NULL = mọi kho app có quyền READ
  warehouse_ids uuid[],
  -- AES-256-GCM: iv(12) || tag(16) || ciphertext; khóa = INVENTORY_MASTER_KEY
  secret_ciphertext bytea NOT NULL,
  secret_key_version int NOT NULL,
  secret_hint varchar(8) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','DISABLED','DELETED')),
  disabled_reason varchar(200),
  consecutive_failures int NOT NULL DEFAULT 0,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  deleted_at timestamptz,
  version int NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (application_id, tenant_id) REFERENCES application_tenants(application_id, tenant_id),
  CHECK ((status = 'DELETED') = (deleted_at IS NOT NULL))
);
CREATE INDEX webhook_subscriptions_live_idx ON webhook_subscriptions (tenant_id) WHERE status IN ('ACTIVE','PAUSED');
CREATE INDEX webhook_subscriptions_app_idx ON webhook_subscriptions (application_id, tenant_id, id);
CREATE TRIGGER webhook_subscriptions_touch BEFORE UPDATE ON webhook_subscriptions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  event_id uuid NOT NULL REFERENCES outbox_events(id),
  event_type varchar(64) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SUCCEEDED','FAILED','DEAD')),
  attempt_count int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_response_status int,
  last_error varchar(1000),
  last_duration_ms int,
  succeeded_at timestamptz,
  replay_count int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, event_id),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES webhook_subscriptions(tenant_id, id)
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status IN ('PENDING','FAILED');
CREATE INDEX webhook_deliveries_subscription_idx ON webhook_deliveries (subscription_id, id);
CREATE TRIGGER webhook_deliveries_touch BEFORE UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
