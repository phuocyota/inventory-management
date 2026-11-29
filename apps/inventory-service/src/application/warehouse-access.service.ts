import { Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { WarehousePermission } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import type { WarehousesTable } from '../db/types.js';
import type { TenantContext } from '../shared/context.js';
import { isUuid } from '../shared/ids.js';

export type WarehouseRow = Selectable<WarehousesTable>;

/** WarehouseGuard: mọi kho chạm tới phải thuộc tenant (else 404) và có grant đúng permission (else 403). */
@Injectable()
export class WarehouseAccessService {
  async assert(trx: Db, ctx: TenantContext, warehouseIds: string[], permission: WarehousePermission): Promise<Map<string, WarehouseRow>> {
    const ids = [...new Set(warehouseIds.map((i) => i.toLowerCase()))];
    if (ids.some((i) => !isUuid(i))) throw new DomainError('NOT_FOUND', 'Không tìm thấy kho');
    const rows = ids.length
      ? await trx.selectFrom('warehouses').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', 'in', ids).execute()
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const missing = ids.filter((i) => !byId.has(i));
    if (missing.length) throw new DomainError('NOT_FOUND', 'Không tìm thấy kho', { warehouseIds: missing });
    if (!ctx.allWarehouses) {
      const grants = await trx
        .selectFrom('warehouse_access_grants')
        .select(['warehouse_id', 'permissions'])
        .where('tenant_id', '=', ctx.tenantId)
        .where('application_id', '=', ctx.applicationId)
        .where('warehouse_id', 'in', ids)
        .execute();
      const g = new Map(grants.map((r) => [r.warehouse_id, r.permissions]));
      const denied = ids.filter((i) => !g.get(i)?.includes(permission));
      if (denied.length) {
        throw new DomainError('WAREHOUSE_ACCESS_DENIED', 'Ứng dụng không có quyền ' + permission + ' trên kho', { warehouseIds: denied, permission });
      }
    }
    return byId;
  }

  /** 'ALL' khi app được cấp toàn bộ kho của tenant. */
  async accessibleIds(db: Db, ctx: TenantContext, permission: WarehousePermission): Promise<string[] | 'ALL'> {
    if (ctx.allWarehouses) return 'ALL';
    const rows = await db
      .selectFrom('warehouse_access_grants')
      .select('warehouse_id')
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId)
      .where(sql<boolean>`${permission} = ANY(permissions)`)
      .execute();
    return rows.map((r) => r.warehouse_id);
  }
}
