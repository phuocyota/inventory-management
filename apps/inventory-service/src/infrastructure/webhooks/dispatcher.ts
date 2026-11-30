import { sql } from 'kysely';
import type { EventEnvelope } from '@inventory-platform/contracts';
import type { Db } from '../../db/database.js';
import { systemClock, type Clock } from '../../shared/clock.js';
import { uuidv7 } from '../../shared/ids.js';
import { writeAudit } from '../audit.js';
import { signWebhook, type SecretBox } from './crypto.js';
import { backoffSeconds, eventItemIds, eventWarehouseIds, redactEventData, shouldDeliver, subscriberScope, type WarehouseScope } from './routing.js';
import { postWebhook, type SendResult } from './sender.js';

export interface DispatcherOptions {
  secretBox: SecretBox | null;
  clock?: Clock;
  batchSize?: number;
  concurrency?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  /** 0 = không tự DISABLED. */
  disableAfterFailures?: number;
  allowPrivateNetworks?: boolean;
  /** Thời gian giữ quyền gửi một delivery đã claim; worker chết giữa chừng ⇒ delivery được gửi lại sau lease. */
  leaseSeconds?: number;
  random?: () => number;
  /** Thay sender (test). */
  send?: typeof postWebhook;
}

export interface FanOutResult {
  events: number;
  deliveries: number;
}

export interface DeliverResult {
  claimed: number;
  succeeded: string[];
  failed: string[];
  dead: string[];
  disabledSubscriptions: string[];
}

interface Claimed {
  id: string;
  tenant_id: string;
  subscription_id: string;
  event_id: string;
  event_type: string;
  attempt_count: number;
  seq: string;
}

interface LoadedSub {
  id: string;
  tenant_id: string;
  application_id: string;
  url: string;
  status: string;
  warehouse_ids: string[] | null;
  secret_ciphertext: Buffer;
  secret_key_version: number;
  all_warehouses: boolean;
  grant_status: string;
  app_status: string;
}

const ACTOR = 'system:webhook-dispatcher';
const USER_AGENT = 'inventory-platform-webhooks/1';

async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]!);
    }),
  );
}

/**
 * P3-03 — Transactional outbox → webhook (at-least-once, ADR-10).
 *
 * 1. fanOut: outbox_events PENDING (ORDER BY seq, FOR UPDATE SKIP LOCKED) → một webhook_delivery cho mỗi subscription
 *    ACTIVE/PAUSED khớp loại event và phạm vi kho (app phải có READ trên kho của event) → PROCESSED. Hai worker không
 *    lấy trùng event (SKIP LOCKED) và UNIQUE (subscription_id, event_id) chặn trùng delivery.
 *    Chỉ event ghi SAU khi subscription được tạo (không bắn lại backlog cũ cho subscription mới).
 * 2. deliverDue: claim delivery đến hạn của subscription ACTIVE bằng một câu UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED):
 *    tăng attempt_count, đẩy next_attempt_at ra sau lease ⇒ worker khác không claim lại; gửi ngoài transaction;
 *    ghi kết quả có điều kiện attempt_count = giá trị đã claim (replay chen giữa thì kết quả cũ bị bỏ).
 *    Payload dựng lúc gửi theo quyền hiện tại: lọc dòng/kho ngoài phạm vi, externalProductId theo mapping của app nhận.
 */
export class WebhookDispatcher {
  private readonly clock: Clock;
  private readonly o: Required<Omit<DispatcherOptions, 'secretBox' | 'clock'>>;

  constructor(
    private readonly db: Db,
    private readonly opts: DispatcherOptions,
  ) {
    this.clock = opts.clock ?? systemClock;
    const timeoutMs = opts.timeoutMs ?? 10_000;
    this.o = {
      batchSize: opts.batchSize ?? 100,
      concurrency: opts.concurrency ?? 10,
      timeoutMs,
      maxAttempts: opts.maxAttempts ?? 10,
      disableAfterFailures: opts.disableAfterFailures ?? 50,
      allowPrivateNetworks: opts.allowPrivateNetworks ?? false,
      leaseSeconds: opts.leaseSeconds ?? Math.ceil(timeoutMs / 1000) * 3 + 30,
      random: opts.random ?? Math.random,
      send: opts.send ?? postWebhook,
    };
  }

  /** Một lượt: xả outbox rồi gửi delivery đến hạn (mỗi bước tối đa maxRounds lượt đầy batch). */
  async runOnce(maxRounds = 5): Promise<{ fanOut: FanOutResult; deliver: DeliverResult }> {
    const fanOut: FanOutResult = { events: 0, deliveries: 0 };
    for (let r = 0; r < maxRounds; r++) {
      const x = await this.fanOut();
      fanOut.events += x.events;
      fanOut.deliveries += x.deliveries;
      if (x.events < this.o.batchSize) break;
    }
    const deliver: DeliverResult = { claimed: 0, succeeded: [], failed: [], dead: [], disabledSubscriptions: [] };
    for (let r = 0; r < maxRounds; r++) {
      const x = await this.deliverDue();
      deliver.claimed += x.claimed;
      deliver.succeeded.push(...x.succeeded);
      deliver.failed.push(...x.failed);
      deliver.dead.push(...x.dead);
      deliver.disabledSubscriptions.push(...x.disabledSubscriptions);
      if (x.claimed < this.o.batchSize) break;
    }
    return { fanOut, deliver };
  }

  async fanOut(): Promise<FanOutResult> {
    return this.db.transaction().execute(async (trx) => {
      const events = await trx
        .selectFrom('outbox_events')
        .select(['id', 'tenant_id', 'event_type', 'payload', 'created_at'])
        .where('status', '=', 'PENDING')
        .orderBy('seq')
        .limit(this.o.batchSize)
        .forUpdate()
        .skipLocked()
        .execute();
      if (!events.length) return { events: 0, deliveries: 0 };
      const tenantIds = [...new Set(events.map((e) => e.tenant_id))];
      const subs = await trx
        .selectFrom('webhook_subscriptions as s')
        .innerJoin('application_tenants as at', (j) => j.onRef('at.application_id', '=', 's.application_id').onRef('at.tenant_id', '=', 's.tenant_id'))
        .innerJoin('applications as a', 'a.id', 's.application_id')
        .select(['s.id', 's.tenant_id', 's.application_id', 's.event_types', 's.warehouse_ids', 's.created_at', 'at.all_warehouses'])
        .where('s.tenant_id', 'in', tenantIds)
        .where('s.status', 'in', ['ACTIVE', 'PAUSED'])
        .where('at.status', '=', 'ACTIVE')
        .where('a.status', '=', 'ACTIVE')
        .execute();
      const readable = await this.readableScopes(trx, subs);
      const now = this.clock.now();
      const rows: { id: string; tenant_id: string; subscription_id: string; event_id: string; event_type: string; next_attempt_at: Date }[] = [];
      for (const e of events) {
        const data = (e.payload as EventEnvelope).data;
        for (const s of subs) {
          if (s.tenant_id !== e.tenant_id || e.created_at < s.created_at) continue;
          const scope = subscriberScope(readable.get(s.application_id + '|' + s.tenant_id)!, s.warehouse_ids);
          if (!shouldDeliver(s.event_types, scope, e.event_type, data)) continue;
          rows.push({ id: uuidv7(), tenant_id: e.tenant_id, subscription_id: s.id, event_id: e.id, event_type: e.event_type, next_attempt_at: now });
        }
      }
      let inserted = 0;
      for (let i = 0; i < rows.length; i += 1000) {
        const r = await trx
          .insertInto('webhook_deliveries')
          .values(rows.slice(i, i + 1000))
          .onConflict((oc) => oc.columns(['subscription_id', 'event_id']).doNothing())
          .executeTakeFirst();
        inserted += Number(r.numInsertedOrUpdatedRows ?? 0);
      }
      await trx
        .updateTable('outbox_events')
        .set({ status: 'PROCESSED', processed_at: now })
        .where('id', 'in', events.map((e) => e.id))
        .execute();
      return { events: events.length, deliveries: inserted };
    });
  }

  async deliverDue(): Promise<DeliverResult> {
    const out: DeliverResult = { claimed: 0, succeeded: [], failed: [], dead: [], disabledSubscriptions: [] };
    const now = this.clock.now();
    const lease = new Date(now.getTime() + this.o.leaseSeconds * 1000);
    const claimed = (
      await sql<Claimed>`
        WITH due AS (
          SELECT d.id FROM webhook_deliveries d
          JOIN webhook_subscriptions s ON s.tenant_id = d.tenant_id AND s.id = d.subscription_id
          WHERE d.status IN ('PENDING', 'FAILED') AND d.next_attempt_at <= ${now} AND s.status = 'ACTIVE'
          ORDER BY d.next_attempt_at, d.id
          LIMIT ${this.o.batchSize}
          FOR UPDATE OF d SKIP LOCKED
        )
        UPDATE webhook_deliveries d
        SET attempt_count = d.attempt_count + 1, last_attempt_at = ${now}, next_attempt_at = ${lease}
        FROM due WHERE d.id = due.id
        RETURNING d.id, d.tenant_id, d.subscription_id, d.event_id, d.event_type, d.attempt_count,
          (SELECT e.seq FROM outbox_events e WHERE e.id = d.event_id) AS seq`.execute(this.db)
    ).rows;
    out.claimed = claimed.length;
    if (!claimed.length) return out;

    const subs = new Map(
      (
        await this.db
          .selectFrom('webhook_subscriptions as s')
          .innerJoin('application_tenants as at', (j) => j.onRef('at.application_id', '=', 's.application_id').onRef('at.tenant_id', '=', 's.tenant_id'))
          .innerJoin('applications as a', 'a.id', 's.application_id')
          .select(['s.id', 's.tenant_id', 's.application_id', 's.url', 's.status', 's.warehouse_ids', 's.secret_ciphertext', 's.secret_key_version', 'at.all_warehouses', 'at.status as grant_status', 'a.status as app_status'])
          .where('s.id', 'in', [...new Set(claimed.map((c) => c.subscription_id))])
          .execute()
      ).map((s) => [s.id, s]),
    );
    const live = [...subs.values()].filter((s) => s.grant_status === 'ACTIVE' && s.app_status === 'ACTIVE');
    const readable = await this.readableScopes(this.db, live);
    const events = new Map(
      (await this.db.selectFrom('outbox_events').select(['id', 'payload']).where('id', 'in', [...new Set(claimed.map((c) => c.event_id))]).execute()).map((e) => [e.id, e.payload as EventEnvelope]),
    );

    // song song giữa các subscription, tuần tự theo seq trong cùng subscription (giữ thứ tự khi không có retry)
    const groups = new Map<string, Claimed[]>();
    for (const c of [...claimed].sort((a, b) => Number(a.seq) - Number(b.seq))) (groups.get(c.subscription_id) ?? groups.set(c.subscription_id, []).get(c.subscription_id)!).push(c);
    await pool([...groups.values()], this.o.concurrency, async (list) => {
      for (const d of list) await this.sendOne(d, subs.get(d.subscription_id)!, events.get(d.event_id)!, readable, now, out);
    });
    return out;
  }

  private async sendOne(d: Claimed, sub: LoadedSub, envelope: EventEnvelope, readable: Map<string, WarehouseScope>, now: Date, out: DeliverResult): Promise<void> {
    {
      if (sub.status !== 'ACTIVE') {
        // bị PAUSE/xóa ngay sau khi claim: trả lại, không tính là một lần gửi
        await this.db
          .updateTable('webhook_deliveries')
          .set({ attempt_count: sql`attempt_count - 1`, next_attempt_at: now })
          .where('id', '=', d.id)
          .where('attempt_count', '=', d.attempt_count)
          .execute();
        return;
      }
      if (sub.grant_status !== 'ACTIVE' || sub.app_status !== 'ACTIVE') {
        await this.finish(d, { ok: false, status: null, error: 'ứng dụng nhận không còn quyền truy cập tenant', durationMs: 0 }, true, out);
        return;
      }
      const scope = subscriberScope(readable.get(sub.application_id + '|' + sub.tenant_id)!, sub.warehouse_ids);
      const whs = eventWarehouseIds(envelope.data);
      if (whs.length && !whs.some((w) => scope === 'ALL' || scope.has(w))) {
        await this.finish(d, { ok: false, status: null, error: 'ứng dụng nhận không còn quyền READ trên kho của event', durationMs: 0 }, true, out);
        return;
      }
      if (!this.opts.secretBox) {
        await this.finish(d, { ok: false, status: null, error: 'thiếu INVENTORY_MASTER_KEY: không ký được webhook', durationMs: 0 }, false, out);
        return;
      }
      let secret: string;
      try {
        secret = this.opts.secretBox.decrypt(sub.secret_ciphertext, sub.secret_key_version);
      } catch (e) {
        await this.finish(d, { ok: false, status: null, error: 'không giải mã được secret: ' + (e as Error).message, durationMs: 0 }, false, out);
        return;
      }
      const mappings = await this.mappings(sub.tenant_id, sub.application_id, eventItemIds(envelope.data));
      const body = JSON.stringify({ ...envelope, data: redactEventData(envelope.data, scope, mappings) });
      const ts = Math.floor(this.clock.now().getTime() / 1000);
      const result = await this.o.send(
        sub.url,
        {
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
          'x-inventory-event-id': envelope.id,
          'x-inventory-event-type': envelope.type,
          'x-inventory-delivery-id': d.id,
          'x-inventory-delivery-attempt': String(d.attempt_count),
          'x-inventory-timestamp': String(ts),
          'x-inventory-signature': signWebhook(secret, ts, body),
        },
        body,
        { timeoutMs: this.o.timeoutMs, allowPrivateNetworks: this.o.allowPrivateNetworks },
      );
      await this.finish(d, result, false, out);
    }
  }

  /** Ghi kết quả (chỉ khi delivery vẫn là lượt đã claim) + bộ đếm thất bại liên tiếp của subscription. */
  private async finish(d: Claimed, r: SendResult, terminal: boolean, out: DeliverResult): Promise<void> {
    const now = this.clock.now();
    if (r.ok) {
      const u = await this.db
        .updateTable('webhook_deliveries')
        .set({ status: 'SUCCEEDED', succeeded_at: now, next_attempt_at: now, last_response_status: r.status, last_error: null, last_duration_ms: r.durationMs })
        .where('id', '=', d.id)
        .where('attempt_count', '=', d.attempt_count)
        .where('status', 'in', ['PENDING', 'FAILED'])
        .executeTakeFirst();
      if (!Number(u.numUpdatedRows)) return;
      out.succeeded.push(d.id);
      await this.db.updateTable('webhook_subscriptions').set({ consecutive_failures: 0, last_success_at: now }).where('id', '=', d.subscription_id).execute();
      return;
    }
    const dead = terminal || d.attempt_count >= this.o.maxAttempts;
    const u = await this.db
      .updateTable('webhook_deliveries')
      .set({
        status: dead ? 'DEAD' : 'FAILED',
        next_attempt_at: dead ? now : new Date(now.getTime() + backoffSeconds(d.attempt_count, this.o.random) * 1000),
        last_response_status: r.status,
        last_error: r.error?.slice(0, 1000) ?? null,
        last_duration_ms: r.durationMs,
      })
      .where('id', '=', d.id)
      .where('attempt_count', '=', d.attempt_count)
      .where('status', 'in', ['PENDING', 'FAILED'])
      .executeTakeFirst();
    if (!Number(u.numUpdatedRows)) return;
    (dead ? out.dead : out.failed).push(d.id);
    if (terminal) return; // lỗi quyền không phải lỗi của endpoint
    const sub = await this.db
      .updateTable('webhook_subscriptions')
      .set({ consecutive_failures: sql`consecutive_failures + 1`, last_failure_at: now })
      .where('id', '=', d.subscription_id)
      .returning(['consecutive_failures', 'status', 'tenant_id', 'application_id'])
      .executeTakeFirst();
    const limit = this.o.disableAfterFailures;
    if (sub && limit > 0 && sub.status === 'ACTIVE' && sub.consecutive_failures >= limit) {
      await this.db.transaction().execute(async (trx) => {
        const off = await trx
          .updateTable('webhook_subscriptions')
          .set({ status: 'DISABLED', disabled_reason: limit + ' lần gửi thất bại liên tiếp', version: sql`version + 1` })
          .where('id', '=', d.subscription_id)
          .where('status', '=', 'ACTIVE')
          .returning('id')
          .executeTakeFirst();
        if (!off) return;
        out.disabledSubscriptions.push(d.subscription_id);
        await writeAudit(trx, null, {
          action: 'webhook.disabled',
          resourceType: 'webhook_subscription',
          resourceId: d.subscription_id,
          tenantId: sub.tenant_id,
          applicationId: sub.application_id,
          actor: ACTOR,
          changes: { consecutiveFailures: sub.consecutive_failures, lastError: r.error },
        });
      });
    }
  }

  /** Kho app có READ, theo cặp (app, tenant). */
  private async readableScopes(db: Db, subs: { application_id: string; tenant_id: string; all_warehouses: boolean }[]): Promise<Map<string, WarehouseScope>> {
    const out = new Map<string, WarehouseScope>();
    const partial: { application_id: string; tenant_id: string }[] = [];
    for (const s of subs) {
      const k = s.application_id + '|' + s.tenant_id;
      if (out.has(k)) continue;
      if (s.all_warehouses) out.set(k, 'ALL');
      else {
        out.set(k, new Set());
        partial.push(s);
      }
    }
    if (!partial.length) return out;
    const grants = await db
      .selectFrom('warehouse_access_grants')
      .select(['application_id', 'tenant_id', 'warehouse_id'])
      .where('tenant_id', 'in', [...new Set(partial.map((p) => p.tenant_id))])
      .where('application_id', 'in', [...new Set(partial.map((p) => p.application_id))])
      .where(sql<boolean>`'READ' = ANY(permissions)`)
      .execute();
    for (const g of grants) {
      const set = out.get(g.application_id + '|' + g.tenant_id);
      if (set && set !== 'ALL') (set as Set<string>).add(g.warehouse_id);
    }
    return out;
  }

  private async mappings(tenantId: string, applicationId: string, itemIds: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (!itemIds.length) return out;
    const rows = await this.db
      .selectFrom('external_product_mappings')
      .select(['item_id', 'external_product_id'])
      .where('tenant_id', '=', tenantId)
      .where('application_id', '=', applicationId)
      .where('status', '=', 'ACTIVE')
      .where('item_id', 'in', itemIds)
      .orderBy('external_product_id')
      .execute();
    for (const r of rows) (out.get(r.item_id) ?? out.set(r.item_id, []).get(r.item_id)!).push(r.external_product_id);
    return out;
  }
}
