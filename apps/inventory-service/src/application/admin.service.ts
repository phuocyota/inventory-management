import { sql } from 'kysely';
import { SCOPES, WAREHOUSE_PERMISSIONS, type Scope, type WarehousePermission } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import { writeAudit } from '../infrastructure/audit.js';
import { generateClientId, generateClientSecret, hashSecret } from '../infrastructure/auth/secrets.js';
import { uuidv7 } from '../shared/ids.js';

/** Đơn vị mặc định seed khi tạo tenant: [code, name, dimension, factorToDimensionBase, allowsFraction]. */
export const DEFAULT_UNITS: ReadonlyArray<readonly [string, string, string, string, boolean]> = [
  ['pcs', 'Cái', 'COUNT', '1', false],
  ['dozen', 'Tá', 'COUNT', '12', false],
  ['mg', 'Miligam', 'MASS', '0.001', true],
  ['g', 'Gam', 'MASS', '1', true],
  ['kg', 'Kilogam', 'MASS', '1000', true],
  ['ml', 'Mililit', 'VOLUME', '1', true],
  ['l', 'Lít', 'VOLUME', '1000', true],
  ['mm', 'Milimet', 'LENGTH', '0.001', true],
  ['cm', 'Centimet', 'LENGTH', '0.01', true],
  ['m', 'Mét', 'LENGTH', '1', true],
  ['m2', 'Mét vuông', 'AREA', '1', true],
  ['box', 'Hộp', 'PACKAGING', '1', false],
  ['pack', 'Gói', 'PACKAGING', '1', false],
  ['carton', 'Thùng', 'PACKAGING', '1', false],
  ['bottle', 'Chai', 'PACKAGING', '1', false],
  ['can', 'Lon', 'PACKAGING', '1', false],
  ['bag', 'Túi', 'PACKAGING', '1', false],
];

const MAX_ACTIVE_CREDENTIALS = 2;

function checkScopes(scopes: string[]): Scope[] {
  const known = new Set<string>(SCOPES);
  const bad = scopes.filter((s) => !known.has(s));
  if (bad.length) throw new DomainError('VALIDATION_FAILED', 'Scope không hợp lệ: ' + bad.join(', '));
  return [...new Set(scopes)] as Scope[];
}

/**
 * Quản trị platform (tenant, application, credential, grant). Dùng từ CLI inventory-admin, không mở qua API công khai.
 */
export class AdminService {
  constructor(
    private readonly db: Db,
    private readonly actor = 'inventory-admin',
  ) {}

  private audit(trx: Db, action: string, resourceType: string, resourceId: string, changes: unknown, tenantId: string | null = null, applicationId: string | null = null) {
    return writeAudit(trx, null, { action, resourceType, resourceId, changes, tenantId, applicationId, actor: this.actor });
  }

  async createTenant(input: { code: string; name: string; timezone?: string }): Promise<{ id: string; code: string }> {
    return this.db.transaction().execute(async (trx) => {
      const id = uuidv7();
      await trx
        .insertInto('tenants')
        .values({ id, code: input.code, name: input.name, timezone: input.timezone, settings: '{}', created_by: this.actor })
        .execute();
      await trx
        .insertInto('units_of_measure')
        .values(
          DEFAULT_UNITS.map(([code, name, dimension, factor, allowsFraction]) => ({
            id: uuidv7(),
            tenant_id: id,
            code,
            name,
            dimension,
            factor_to_dimension_base: factor,
            allows_fraction: allowsFraction,
          })),
        )
        .execute();
      await this.audit(trx, 'tenant.created', 'tenant', id, { code: input.code, name: input.name }, id);
      return { id, code: input.code };
    });
  }

  async setTenantStatus(code: string, status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED'): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const t = await trx.updateTable('tenants').set({ status, version: sql`version + 1` }).where('code', '=', code).returning('id').executeTakeFirst();
      if (!t) throw new DomainError('NOT_FOUND', 'Không tìm thấy tenant ' + code);
      await this.audit(trx, 'tenant.status_changed', 'tenant', t.id, { status }, t.id);
    });
  }

  async createApplication(input: { code: string; name: string; rateLimitPerMinute?: number }): Promise<{ id: string; code: string }> {
    return this.db.transaction().execute(async (trx) => {
      const id = uuidv7();
      await trx
        .insertInto('applications')
        .values({ id, code: input.code, name: input.name, rate_limit_per_minute: input.rateLimitPerMinute, created_by: this.actor })
        .execute();
      await this.audit(trx, 'application.created', 'application', id, { code: input.code, name: input.name }, null, id);
      return { id, code: input.code };
    });
  }

  /** P3-05: đổi giới hạn request/phút của app; API áp dụng sau ≤ AUTH_CACHE_TTL_MS (cache credential). */
  async setApplicationRateLimit(code: string, perMinute: number): Promise<void> {
    if (!Number.isInteger(perMinute) || perMinute < 1) throw new DomainError('VALIDATION_FAILED', 'per-minute phải là số nguyên ≥ 1');
    await this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('applications').select(['id', 'rate_limit_per_minute']).where('code', '=', code).forUpdate().executeTakeFirst();
      if (!before) throw new DomainError('NOT_FOUND', 'Không tìm thấy application ' + code);
      await trx
        .updateTable('applications')
        .set({ rate_limit_per_minute: perMinute, updated_at: new Date(), version: sql`version + 1` })
        .where('id', '=', before.id)
        .execute();
      await this.audit(trx, 'application.rate_limit_changed', 'application', before.id, { from: before.rate_limit_per_minute, to: perMinute }, null, before.id);
    });
  }

  private async ids(trx: Db, appCode: string, tenantCode?: string): Promise<{ appId: string; tenantId: string | null }> {
    const app = await trx.selectFrom('applications').select('id').where('code', '=', appCode).executeTakeFirst();
    if (!app) throw new DomainError('NOT_FOUND', 'Không tìm thấy application ' + appCode);
    if (!tenantCode) return { appId: app.id, tenantId: null };
    const t = await trx.selectFrom('tenants').select('id').where('code', '=', tenantCode).executeTakeFirst();
    if (!t) throw new DomainError('NOT_FOUND', 'Không tìm thấy tenant ' + tenantCode);
    return { appId: app.id, tenantId: t.id };
  }

  /** Cho app truy cập tenant với tập scope tối đa (scope thực tế = token ∩ allowed_scopes). */
  async grantTenant(input: { appCode: string; tenantCode: string; scopes: string[]; allWarehouses?: boolean }): Promise<void> {
    const scopes = checkScopes(input.scopes);
    await this.db.transaction().execute(async (trx) => {
      const { appId, tenantId } = await this.ids(trx, input.appCode, input.tenantCode);
      await trx
        .insertInto('application_tenants')
        .values({ application_id: appId, tenant_id: tenantId!, allowed_scopes: scopes, all_warehouses: input.allWarehouses ?? false, created_by: this.actor })
        .onConflict((oc) =>
          oc.columns(['application_id', 'tenant_id']).doUpdateSet({ allowed_scopes: scopes, all_warehouses: input.allWarehouses ?? false, status: 'ACTIVE' }),
        )
        .execute();
      await this.audit(trx, 'application_tenant.granted', 'application_tenant', appId + ':' + tenantId, { scopes, allWarehouses: input.allWarehouses ?? false }, tenantId, appId);
    });
  }

  async revokeTenant(input: { appCode: string; tenantCode: string }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { appId, tenantId } = await this.ids(trx, input.appCode, input.tenantCode);
      await trx.updateTable('application_tenants').set({ status: 'REVOKED' }).where('application_id', '=', appId).where('tenant_id', '=', tenantId!).execute();
      await this.audit(trx, 'application_tenant.revoked', 'application_tenant', appId + ':' + tenantId, null, tenantId, appId);
    });
  }

  async grantWarehouse(input: { appCode: string; tenantCode: string; warehouseCode: string; permissions: string[] }): Promise<void> {
    const allowed = new Set<string>(WAREHOUSE_PERMISSIONS);
    const permissions = [...new Set(input.permissions)];
    if (!permissions.length || permissions.some((p) => !allowed.has(p))) {
      throw new DomainError('VALIDATION_FAILED', 'permissions ∈ ' + WAREHOUSE_PERMISSIONS.join(','));
    }
    await this.db.transaction().execute(async (trx) => {
      const { appId, tenantId } = await this.ids(trx, input.appCode, input.tenantCode);
      const w = await trx.selectFrom('warehouses').select('id').where('tenant_id', '=', tenantId!).where('code', '=', input.warehouseCode).executeTakeFirst();
      if (!w) throw new DomainError('NOT_FOUND', 'Không tìm thấy kho ' + input.warehouseCode);
      await trx
        .insertInto('warehouse_access_grants')
        .values({ tenant_id: tenantId!, application_id: appId, warehouse_id: w.id, permissions: permissions as WarehousePermission[], created_by: this.actor })
        .onConflict((oc) => oc.columns(['tenant_id', 'application_id', 'warehouse_id']).doUpdateSet({ permissions }))
        .execute();
      await this.audit(trx, 'warehouse_grant.granted', 'warehouse', w.id, { applicationId: appId, permissions }, tenantId, appId);
    });
  }

  async revokeWarehouse(input: { appCode: string; tenantCode: string; warehouseCode: string }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const { appId, tenantId } = await this.ids(trx, input.appCode, input.tenantCode);
      const w = await trx.selectFrom('warehouses').select('id').where('tenant_id', '=', tenantId!).where('code', '=', input.warehouseCode).executeTakeFirst();
      if (!w) throw new DomainError('NOT_FOUND', 'Không tìm thấy kho ' + input.warehouseCode);
      await trx.deleteFrom('warehouse_access_grants').where('tenant_id', '=', tenantId!).where('application_id', '=', appId).where('warehouse_id', '=', w.id).execute();
      await this.audit(trx, 'warehouse_grant.revoked', 'warehouse', w.id, { applicationId: appId }, tenantId, appId);
    });
  }

  /** Secret chỉ trả về một lần; DB chỉ giữ argon2id hash. */
  async createCredential(input: { appCode: string; scopes?: string[]; expiresAt?: Date; rotatedFromId?: string }): Promise<{ credentialId: string; clientId: string; clientSecret: string }> {
    const scopes = checkScopes(input.scopes ?? [...SCOPES]);
    const clientSecret = generateClientSecret();
    const secretHash = await hashSecret(clientSecret);
    return this.db.transaction().execute(async (trx) => {
      const { appId } = await this.ids(trx, input.appCode);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'cred:' + appId}, 0))`.execute(trx);
      const active = await trx
        .selectFrom('api_credentials')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('application_id', '=', appId)
        .where('status', '=', 'ACTIVE')
        .executeTakeFirstOrThrow();
      if (Number(active.n) >= MAX_ACTIVE_CREDENTIALS) {
        throw new DomainError('BUSINESS_RULE_VIOLATION', 'Tối đa ' + MAX_ACTIVE_CREDENTIALS + ' credential ACTIVE mỗi application; thu hồi credential cũ trước');
      }
      const id = uuidv7();
      const clientId = generateClientId();
      await trx
        .insertInto('api_credentials')
        .values({
          id,
          application_id: appId,
          client_id: clientId,
          secret_hash: secretHash,
          secret_hint: clientSecret.slice(-4),
          scopes,
          expires_at: input.expiresAt ?? null,
          rotated_from_id: input.rotatedFromId ?? null,
        })
        .execute();
      await this.audit(trx, input.rotatedFromId ? 'credential.rotated' : 'credential.created', 'api_credential', id, { clientId, scopes, rotatedFromId: input.rotatedFromId ?? null }, null, appId);
      return { credentialId: id, clientId, clientSecret };
    });
  }

  async rotateCredential(clientId: string): Promise<{ credentialId: string; clientId: string; clientSecret: string }> {
    const old = await this.db
      .selectFrom('api_credentials as c')
      .innerJoin('applications as a', 'a.id', 'c.application_id')
      .select(['c.id', 'c.scopes', 'c.status', 'a.code'])
      .where('c.client_id', '=', clientId)
      .executeTakeFirst();
    if (!old || old.status !== 'ACTIVE') throw new DomainError('NOT_FOUND', 'Không tìm thấy credential ACTIVE ' + clientId);
    return this.createCredential({ appCode: old.code, scopes: old.scopes, rotatedFromId: old.id });
  }

  async revokeCredential(clientId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('api_credentials')
        .set({ status: 'REVOKED', revoked_at: new Date(), revoked_by: this.actor })
        .where('client_id', '=', clientId)
        .where('status', '=', 'ACTIVE')
        .returning(['id', 'application_id'])
        .executeTakeFirst();
      if (!r) throw new DomainError('NOT_FOUND', 'Không tìm thấy credential ACTIVE ' + clientId);
      await this.audit(trx, 'credential.revoked', 'api_credential', r.id, { clientId }, null, r.application_id);
    });
  }
}
