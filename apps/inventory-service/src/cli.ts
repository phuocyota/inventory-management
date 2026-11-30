import { parseArgs } from 'node:util';
import { DomainError } from '@inventory-platform/core';
import { AdminService } from './application/admin.service.js';
import { ReconciliationService } from './application/reconciliation.service.js';
import { createDatabase } from './db/database.js';
import { BatchExpiryJob } from './infrastructure/jobs/batch-expiry.job.js';
import { ReservationExpiryJob } from './infrastructure/jobs/reservation-expiry.job.js';
import { loadConfig } from './config.js';
import { createDispatcher } from './worker.js';

const HELP = `inventory-admin <command> [options]

  tenant:create        --code <code> --name <name> [--timezone Asia/Ho_Chi_Minh]
  tenant:status        --code <code> --status ACTIVE|SUSPENDED|ARCHIVED
  app:create           --code <code> --name <name> [--per-minute 600]
  app:rate-limit       --code <code> --per-minute <n>   (giới hạn request/phút của app, chung mọi credential/tenant)
  app:grant-tenant     --app <code> --tenant <code> --scopes <s1,s2|all> [--all-warehouses]
  app:revoke-tenant    --app <code> --tenant <code>
  warehouse:grant      --app <code> --tenant <code> --warehouse <code> --permissions READ,WRITE,RESERVE,STOCKTAKE
  warehouse:revoke     --app <code> --tenant <code> --warehouse <code>
  credential:create    --app <code> [--scopes <s1,s2>]      (secret chỉ in MỘT lần)
  credential:rotate    --client-id <id>
  credential:revoke    --client-id <id>
  reconcile            [--tenant-id <uuid>]
  reservations:expire  (chạy job hết hạn reservation một lượt)
  batches:expire       [--tenant-id <uuid>]  (chạy job phát hiện lô hết hạn một lượt)
  webhooks:dispatch    (xả outbox + gửi webhook đến hạn một lượt; cần cấu hình như worker)
`;

function req(v: string | undefined, name: string): string {
  if (!v) throw new Error('Thiếu --' + name);
  return v;
}
const list = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') {
    console.log(HELP);
    return;
  }
  const { values: o } = parseArgs({
    args: rest,
    options: {
      code: { type: 'string' },
      name: { type: 'string' },
      timezone: { type: 'string' },
      status: { type: 'string' },
      app: { type: 'string' },
      tenant: { type: 'string' },
      'tenant-id': { type: 'string' },
      warehouse: { type: 'string' },
      scopes: { type: 'string' },
      permissions: { type: 'string' },
      'all-warehouses': { type: 'boolean' },
      'client-id': { type: 'string' },
      'per-minute': { type: 'string' },
    },
  });
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Thiếu DATABASE_URL');
  const db = createDatabase(url, 2);
  const admin = new AdminService(db, process.env.ADMIN_ACTOR ?? 'inventory-admin');
  const allScopes = (v: string | undefined) => (v === 'all' ? undefined : list(v));
  try {
    switch (command) {
      case 'tenant:create':
        console.log(JSON.stringify(await admin.createTenant({ code: req(o.code, 'code'), name: req(o.name, 'name'), timezone: o.timezone }), null, 2));
        break;
      case 'tenant:status':
        await admin.setTenantStatus(req(o.code, 'code'), req(o.status, 'status') as 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED');
        console.log('ok');
        break;
      case 'app:create':
        console.log(
          JSON.stringify(
            await admin.createApplication({ code: req(o.code, 'code'), name: req(o.name, 'name'), rateLimitPerMinute: o['per-minute'] ? Number(o['per-minute']) : undefined }),
            null,
            2,
          ),
        );
        break;
      case 'app:rate-limit':
        await admin.setApplicationRateLimit(req(o.code, 'code'), Number(req(o['per-minute'], 'per-minute')));
        console.log('ok');
        break;
      case 'app:grant-tenant': {
        const { SCOPES } = await import('@inventory-platform/contracts');
        const scopes = allScopes(req(o.scopes, 'scopes')) ?? [...SCOPES];
        await admin.grantTenant({ appCode: req(o.app, 'app'), tenantCode: req(o.tenant, 'tenant'), scopes, allWarehouses: o['all-warehouses'] ?? false });
        console.log('ok');
        break;
      }
      case 'app:revoke-tenant':
        await admin.revokeTenant({ appCode: req(o.app, 'app'), tenantCode: req(o.tenant, 'tenant') });
        console.log('ok');
        break;
      case 'warehouse:grant':
        await admin.grantWarehouse({ appCode: req(o.app, 'app'), tenantCode: req(o.tenant, 'tenant'), warehouseCode: req(o.warehouse, 'warehouse'), permissions: list(req(o.permissions, 'permissions'))! });
        console.log('ok');
        break;
      case 'warehouse:revoke':
        await admin.revokeWarehouse({ appCode: req(o.app, 'app'), tenantCode: req(o.tenant, 'tenant'), warehouseCode: req(o.warehouse, 'warehouse') });
        console.log('ok');
        break;
      case 'credential:create':
        console.log(JSON.stringify(await admin.createCredential({ appCode: req(o.app, 'app'), scopes: allScopes(o.scopes) }), null, 2));
        console.error('!! Lưu client_secret ngay: không thể xem lại.');
        break;
      case 'credential:rotate':
        console.log(JSON.stringify(await admin.rotateCredential(req(o['client-id'], 'client-id')), null, 2));
        console.error('!! Deploy secret mới cho app rồi chạy credential:revoke với client id cũ.');
        break;
      case 'credential:revoke':
        await admin.revokeCredential(req(o['client-id'], 'client-id'));
        console.log('ok (token đang lưu hành hết hiệu lực trong ≤ 30s)');
        break;
      case 'reconcile': {
        const r = await new ReconciliationService(db).run(o['tenant-id']);
        console.log(JSON.stringify(r, null, 2));
        if (r.status !== 'PASSED') process.exitCode = 2;
        break;
      }
      case 'reservations:expire': {
        const r = await new ReservationExpiryJob(db, { batchSize: 1000 }).runOnce();
        console.log(JSON.stringify(r, null, 2));
        if (r.failed.length) process.exitCode = 2;
        break;
      }
      case 'batches:expire': {
        const r = await new BatchExpiryJob(db).runOnce(o['tenant-id']);
        console.log(JSON.stringify(r, null, 2));
        if (r.failed.length) process.exitCode = 2;
        break;
      }
      case 'webhooks:dispatch': {
        const r = await createDispatcher(loadConfig({ INVENTORY_JWT_SECRET: 'x'.repeat(32), ...process.env }), db).runOnce();
        console.log(JSON.stringify(r, null, 2));
        if (r.deliver.dead.length) process.exitCode = 2;
        break;
      }
      default:
        console.error('Lệnh không hợp lệ: ' + command + '\n\n' + HELP);
        process.exitCode = 1;
    }
  } finally {
    await db.destroy();
  }
}

main().catch((e) => {
  const msg = e instanceof DomainError ? e.code + ': ' + e.message : (e as Error).message;
  console.error(msg);
  process.exit(1);
});
