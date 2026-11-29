-- Infrastructure: audit, idempotency, outbox, reconciliation
CREATE TABLE audit_logs (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid,
  application_id uuid,
  credential_id uuid,
  actor varchar(128),
  action varchar(64) NOT NULL,
  resource_type varchar(64) NOT NULL,
  resource_id varchar(128),
  request_id varchar(64),
  ip inet,
  user_agent varchar(256),
  changes jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_resource_idx ON audit_logs (tenant_id, resource_type, resource_id, created_at);
CREATE INDEX audit_logs_time_idx ON audit_logs (tenant_id, created_at);
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE idempotency_keys (
  application_id uuid NOT NULL,
  idempotency_key varchar(255) NOT NULL,
  tenant_id uuid NOT NULL,
  request_method varchar(8) NOT NULL,
  request_path varchar(256) NOT NULL,
  request_hash char(64) NOT NULL,
  response_status int NOT NULL,
  response_body jsonb NOT NULL,
  resource_type varchar(64),
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (application_id, idempotency_key)
);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  tenant_id uuid NOT NULL,
  event_type varchar(64) NOT NULL,
  aggregate_type varchar(32) NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL,
  correlation_id varchar(64),
  occurred_at timestamptz NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSED')),
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (seq) WHERE status = 'PENDING';

CREATE TABLE reconciliation_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status varchar(16) NOT NULL CHECK (status IN ('RUNNING','PASSED','FAILED','ERROR')),
  checked_keys bigint NOT NULL DEFAULT 0,
  issue_count int NOT NULL DEFAULT 0,
  error text
);

CREATE TABLE reconciliation_issues (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  tenant_id uuid NOT NULL,
  issue_type varchar(32) NOT NULL CHECK (issue_type IN ('BALANCE_LEDGER_MISMATCH','LEDGER_CHAIN_BROKEN','SERIAL_COUNT_MISMATCH','RESERVED_MISMATCH','DOCUMENT_SERIAL_COUNT_MISMATCH','ORPHAN_SERIAL_STATE','DOCUMENT_LINE_MISMATCH')),
  balance_id uuid,
  item_id uuid,
  warehouse_id uuid,
  batch_id uuid,
  serial_id uuid,
  expected numeric(20,6),
  actual numeric(20,6),
  details jsonb,
  resolved_at timestamptz,
  resolution_document_id uuid,
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reconciliation_issues_open_idx ON reconciliation_issues (tenant_id) WHERE resolved_at IS NULL;
