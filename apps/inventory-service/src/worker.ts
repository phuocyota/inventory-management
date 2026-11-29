import { ReconciliationService } from './application/reconciliation.service.js';
import type { AppConfig } from './config.js';
import type { Db } from './db/database.js';
import { BatchExpiryJob } from './infrastructure/jobs/batch-expiry.job.js';
import { ReservationExpiryJob } from './infrastructure/jobs/reservation-expiry.job.js';
import type { Logger } from './infrastructure/logger.js';

/** ROLE=worker: job nền — reconciliation định kỳ, dọn idempotency key hết hạn, hết hạn reservation (P2-06), lô hết hạn (P2-09). */
export function startWorker(config: AppConfig, db: Db, logger: Logger): { stop(): void } {
  const timers: NodeJS.Timeout[] = [];
  const recon = new ReconciliationService(db);

  const reconcile = async () => {
    const r = await recon.run();
    const log = r.status === 'PASSED' ? logger.info.bind(logger) : logger.error.bind(logger);
    log({ job: 'reconciliation', runId: r.runId, status: r.status, checkedKeys: r.checkedKeys, issues: r.issues.length, error: r.error }, 'reconciliation finished');
  };
  const purge = async () => {
    const res = await db.deleteFrom('idempotency_keys').where('expires_at', '<', new Date()).executeTakeFirst();
    logger.info({ job: 'idempotency-purge', deleted: Number(res.numDeletedRows) }, 'idempotency purge finished');
  };
  const expiry = new ReservationExpiryJob(db, { batchSize: config.RESERVATION_EXPIRY_BATCH_SIZE, lockTimeoutMs: config.LOCK_TIMEOUT_MS });
  let expiring = false;
  const expire = async () => {
    if (expiring) return; // lượt trước chưa xong
    expiring = true;
    try {
      // xả dần backlog: lượt đầy batch thì quét tiếp (tối đa 10 lượt mỗi tick)
      for (let round = 0; round < 10; round++) {
        const r = await expiry.runOnce();
        if (r.expired.length || r.failed.length) {
          const log = r.failed.length ? logger.error.bind(logger) : logger.info.bind(logger);
          log({ job: 'reservation-expiry', scanned: r.scanned, expired: r.expired.length, skipped: r.skipped, failed: r.failed }, 'reservation expiry finished');
        }
        if (r.scanned < config.RESERVATION_EXPIRY_BATCH_SIZE || !r.expired.length) break;
      }
    } finally {
      expiring = false;
    }
  };
  const batchExpiry = new BatchExpiryJob(db);
  let batchExpiring = false;
  const expireBatches = async () => {
    if (batchExpiring) return;
    batchExpiring = true;
    try {
      const r = await batchExpiry.runOnce();
      if (r.marked || r.failed.length) {
        const log = r.failed.length ? logger.error.bind(logger) : logger.info.bind(logger);
        log({ job: 'batch-expiry', tenants: r.tenants, marked: r.marked, emitted: r.emitted.length, failed: r.failed }, 'batch expiry finished');
      }
    } finally {
      batchExpiring = false;
    }
  };
  const safe = (name: string, fn: () => Promise<void>) => () => {
    fn().catch((e) => logger.error({ job: name, err: e }, 'job failed'));
  };

  if (config.RECONCILIATION_INTERVAL_MINUTES > 0) {
    timers.push(setInterval(safe('reconciliation', reconcile), config.RECONCILIATION_INTERVAL_MINUTES * 60_000));
  }
  if (config.RESERVATION_EXPIRY_INTERVAL_SECONDS > 0) {
    timers.push(setInterval(safe('reservation-expiry', expire), config.RESERVATION_EXPIRY_INTERVAL_SECONDS * 1000));
  }
  if (config.BATCH_EXPIRY_INTERVAL_MINUTES > 0) {
    timers.push(setInterval(safe('batch-expiry', expireBatches), config.BATCH_EXPIRY_INTERVAL_MINUTES * 60_000));
    timers.push(setTimeout(safe('batch-expiry', expireBatches), 10_000));
  }
  timers.push(setInterval(safe('idempotency-purge', purge), 3600_000));
  setTimeout(safe('idempotency-purge', purge), 5_000);
  logger.info({ reconciliationIntervalMinutes: config.RECONCILIATION_INTERVAL_MINUTES, reservationExpiryIntervalSeconds: config.RESERVATION_EXPIRY_INTERVAL_SECONDS, batchExpiryIntervalMinutes: config.BATCH_EXPIRY_INTERVAL_MINUTES }, 'worker started');
  return { stop: () => timers.forEach((t) => clearInterval(t)) };
}
