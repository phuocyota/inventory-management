-- Integration domain: tenants, applications, credentials
CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  code varchar(64) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','ARCHIVED')),
  timezone varchar(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  version int NOT NULL DEFAULT 1
);

CREATE TABLE applications (
  id uuid PRIMARY KEY,
  code varchar(64) NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9][a-z0-9-]{1,63}$'),
  name varchar(200) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','ARCHIVED')),
  rate_limit_per_minute int NOT NULL DEFAULT 600 CHECK (rate_limit_per_minute > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  version int NOT NULL DEFAULT 1
);

CREATE TABLE application_tenants (
  application_id uuid NOT NULL REFERENCES applications(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED')),
  allowed_scopes text[] NOT NULL,
  all_warehouses boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by varchar(128),
  PRIMARY KEY (application_id, tenant_id)
);
CREATE INDEX application_tenants_tenant_idx ON application_tenants (tenant_id);

CREATE TABLE api_credentials (
  id uuid PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES applications(id),
  client_id varchar(64) NOT NULL UNIQUE,
  secret_hash text NOT NULL,
  secret_hint varchar(8) NOT NULL,
  scopes text[] NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED')),
  expires_at timestamptz,
  rotated_from_id uuid REFERENCES api_credentials(id),
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by varchar(128),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL))
);
CREATE INDEX api_credentials_app_active_idx ON api_credentials (application_id) WHERE status = 'ACTIVE';

CREATE TRIGGER tenants_touch BEFORE UPDATE ON tenants FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER applications_touch BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER application_tenants_touch BEFORE UPDATE ON application_tenants FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
