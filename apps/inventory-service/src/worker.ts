import { ReconciliationService } from './application/reconciliation.service.js';
import type { AppConfig } from './config.js';
import type { Db } from './db/database.js';
import { BatchExpiryJob } from './infrastructure/jobs/batch-expiry.job.js';
import { ReservationExpiryJob } from './infrastructure/jobs/reservation-expiry.job.js';
import { createSecretBox } from './infrastructure/webhooks/crypto.js';
import { WebhookDispatcher } from './infrastructure/webhooks/dispatcher.js';
import type { Logger } from './infrastructure/logger.js';
import { PostgresRateLimitStore } from './infrastructure/rate-limit/store.js';

/** ROLE=worker: job nền — reconciliation định kỳ, dọn idempotency key hết hạn (+ bucket rate limit idle khi store=postgres), hết hạn reservation (P2-06), lô hết hạn (P2-09), webhook dispatcher (P3-03). */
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
    if (config.RATE_LIMIT_STORE === 'postgres') {
      const n = await new PostgresRateLimitStore(db).purge();
      logger.info({ job: 'rate-limit-purge', deleted: n }, 'rate limit bucket purge finished');
    }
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
  const dispatcher = createDispatcher(config, db);
  let dispatching = false;
  const dispatch = async () => {
    if (dispatching) return;
    dispatching = true;
    try {
      const r = await dispatcher.runOnce();
      const d = r.deliver;
      if (r.fanOut.events || d.claimed) {
        const log = d.dead.length || d.disabledSubscriptions.length ? logger.warn.bind(logger) : logger.debug.bind(logger);
        log({ job: 'webhook-dispatch', events: r.fanOut.events, deliveries: r.fanOut.deliveries, claimed: d.claimed, succeeded: d.succeeded.length, failed: d.failed.length, dead: d.dead, disabledSubscriptions: d.disabledSubscriptions }, 'webhook dispatch finished');
      }
    } finally {
      dispatching = false;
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
  if (config.WEBHOOK_DISPATCH_INTERVAL_MS > 0) {
    if (!config.INVENTORY_MASTER_KEY) logger.warn('INVENTORY_MASTER_KEY chưa đặt: webhook không ký được (delivery sẽ thất bại)');
    timers.push(setInterval(safe('webhook-dispatch', dispatch), config.WEBHOOK_DISPATCH_INTERVAL_MS));
  }
  timers.push(setInterval(safe('idempotency-purge', purge), 3600_000));
  setTimeout(safe('idempotency-purge', purge), 5_000);
  logger.info({ reconciliationIntervalMinutes: config.RECONCILIATION_INTERVAL_MINUTES, reservationExpiryIntervalSeconds: config.RESERVATION_EXPIRY_INTERVAL_SECONDS, batchExpiryIntervalMinutes: config.BATCH_EXPIRY_INTERVAL_MINUTES, webhookDispatchIntervalMs: config.WEBHOOK_DISPATCH_INTERVAL_MS }, 'worker started');
  return { stop: () => timers.forEach((t) => clearInterval(t)) };
}

export function createDispatcher(config: AppConfig, db: Db): WebhookDispatcher {
  return new WebhookDispatcher(db, {
    secretBox: createSecretBox(config),
    batchSize: config.WEBHOOK_BATCH_SIZE,
    concurrency: config.WEBHOOK_CONCURRENCY,
    timeoutMs: config.WEBHOOK_TIMEOUT_MS,
    maxAttempts: config.WEBHOOK_MAX_ATTEMPTS,
    disableAfterFailures: config.WEBHOOK_DISABLE_AFTER_FAILURES,
    allowPrivateNetworks: config.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
  });
}
