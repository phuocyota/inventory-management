import type { Db } from '../db/database.js';
import type { TenantContext } from '../shared/context.js';
import { uuidv7 } from '../shared/ids.js';

export interface AuditEntry {
  action: string;
  resourceType: string;
  resourceId?: string | null;
  changes?: unknown;
  tenantId?: string | null;
  applicationId?: string | null;
  actor?: string | null;
}

/** Ghi audit trong cùng transaction với thay đổi (rollback cùng nhau). */
export async function writeAudit(trx: Db, ctx: TenantContext | null, e: AuditEntry): Promise<void> {
  await trx
    .insertInto('audit_logs')
    .values({
      id: uuidv7(),
      tenant_id: e.tenantId !== undefined ? e.tenantId : (ctx?.tenantId ?? null),
      application_id: e.applicationId !== undefined ? e.applicationId : (ctx?.applicationId ?? null),
      credential_id: ctx?.credentialId ?? null,
      actor: e.actor ?? (ctx ? (ctx.actor ?? ctx.applicationCode) : null),
      action: e.action,
      resource_type: e.resourceType,
      resource_id: e.resourceId ?? null,
      request_id: ctx?.requestId ?? null,
      changes: e.changes === undefined ? null : JSON.stringify(e.changes),
    })
    .execute();
}
