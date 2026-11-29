import type { Scope } from '@inventory-platform/contracts';

/** Danh tính đã xác thực của request; truyền tường minh xuống use case/repository. */
export interface TenantContext {
  tenantId: string;
  tenantStatus: string;
  applicationId: string;
  applicationCode: string;
  credentialId: string;
  scopes: ReadonlySet<Scope>;
  /** application_tenants.all_warehouses: bỏ qua warehouse grants trong tenant. */
  allWarehouses: boolean;
  /** X-Actor-Id: chỉ để audit, không dùng phân quyền. */
  actor: string | null;
  requestId: string;
}

export function actorOf(ctx: TenantContext): string {
  return (ctx.actor ? ctx.actor + '@' : '') + ctx.applicationCode;
}
