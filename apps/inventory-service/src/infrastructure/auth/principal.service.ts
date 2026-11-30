import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '../../config.js';
import type { Db } from '../../db/database.js';
import { CONFIG, DB } from '../../shared/tokens.js';

export interface TenantGrant {
  allowedScopes: string[];
  allWarehouses: boolean;
  tenantStatus: string;
}

export interface CredentialInfo {
  appCode: string;
  rateLimitPerMinute: number;
}

interface Cached<T> {
  at: number;
  value: T;
}

/**
 * Kiểm tra credential/app/tenant grant mỗi request, cache ngắn (AUTH_CACHE_TTL_MS, mặc định 30s)
 * ⇒ credential bị thu hồi mất hiệu lực trong ≤ 30s kể cả khi thu hồi từ process khác (CLI).
 */
@Injectable()
export class PrincipalService {
  private readonly credentials = new Map<string, Cached<CredentialInfo | null>>();
  private readonly grants = new Map<string, Cached<TenantGrant | null>>();

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private fresh<T>(c: Cached<T> | undefined): c is Cached<T> {
    return c !== undefined && Date.now() - c.at < this.config.AUTH_CACHE_TTL_MS;
  }

  private remember<T>(map: Map<string, Cached<T>>, key: string, value: T): T {
    if (map.size > 10000) map.clear();
    if (this.config.AUTH_CACHE_TTL_MS > 0) map.set(key, { at: Date.now(), value });
    return value;
  }

  async credential(credentialId: string, applicationId: string): Promise<CredentialInfo | null> {
    const key = credentialId + '|' + applicationId;
    const hit = this.credentials.get(key);
    if (this.fresh(hit)) return hit.value;
    const row = await this.db
      .selectFrom('api_credentials as c')
      .innerJoin('applications as a', 'a.id', 'c.application_id')
      .select(['c.status', 'c.expires_at', 'c.application_id', 'a.status as app_status', 'a.code as app_code', 'a.rate_limit_per_minute'])
      .where('c.id', '=', credentialId)
      .executeTakeFirst();
    const ok =
      row !== undefined &&
      row.status === 'ACTIVE' &&
      row.app_status === 'ACTIVE' &&
      row.application_id === applicationId &&
      (row.expires_at === null || row.expires_at.getTime() > Date.now());
    return this.remember(this.credentials, key, ok ? { appCode: row.app_code, rateLimitPerMinute: row.rate_limit_per_minute } : null);
  }

  async tenantGrant(applicationId: string, tenantId: string): Promise<TenantGrant | null> {
    const key = applicationId + '|' + tenantId;
    const hit = this.grants.get(key);
    if (this.fresh(hit)) return hit.value;
    const row = await this.db
      .selectFrom('application_tenants as at')
      .innerJoin('tenants as t', 't.id', 'at.tenant_id')
      .select(['at.allowed_scopes', 'at.all_warehouses', 't.status as tenant_status'])
      .where('at.application_id', '=', applicationId)
      .where('at.tenant_id', '=', tenantId)
      .where('at.status', '=', 'ACTIVE')
      .executeTakeFirst();
    const value = row ? { allowedScopes: row.allowed_scopes, allWarehouses: row.all_warehouses, tenantStatus: row.tenant_status } : null;
    return this.remember(this.grants, key, value);
  }

  invalidate(): void {
    this.credentials.clear();
    this.grants.clear();
  }
}
