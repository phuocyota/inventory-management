import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { CreateWebhookInput, UpdateWebhookInput } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { WebhookDeliveriesTable, WebhookSubscriptionsTable } from '../db/types.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import { createSecretBox, generateWebhookSecret, requireSecretBox, type SecretBox } from '../infrastructure/webhooks/crypto.js';
import { assertAllowedWebhookUrl } from '../infrastructure/webhooks/url-guard.js';
import { actorOf, type TenantContext } from '../shared/context.js';
import { decodeCursor, requireUuid, toPage, uuidv7 } from '../shared/ids.js';
import { CONFIG, DB } from '../shared/tokens.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

type SubRow = Selectable<WebhookSubscriptionsTable>;
type DeliveryRow = Selectable<WebhookDeliveriesTable>;

/** Số subscription chưa xóa tối đa cho mỗi (app, tenant). */
const MAX_SUBSCRIPTIONS = 20;

export interface WebhookDto {
  id: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  warehouseIds: string[] | null;
  status: string;
  disabledReason: string | null;
  secretHint: string;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Chỉ có trong response tạo / rotateSecret (không lưu, replay idempotency trả null). */
  secret?: string | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function dto(r: SubRow): WebhookDto {
  return {
    id: r.id,
    url: r.url,
    description: r.description,
    eventTypes: r.event_types,
    warehouseIds: r.warehouse_ids,
    status: r.status,
    disabledReason: r.disabled_reason,
    secretHint: r.secret_hint,
    consecutiveFailures: r.consecutive_failures,
    lastSuccessAt: iso(r.last_success_at),
    lastFailureAt: iso(r.last_failure_at),
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function deliveryDto(r: DeliveryRow) {
  const waiting = r.status === 'PENDING' || r.status === 'FAILED';
  return {
    id: r.id,
    subscriptionId: r.subscription_id,
    eventId: r.event_id,
    eventType: r.event_type,
    status: r.status,
    attemptCount: r.attempt_count,
    nextAttemptAt: waiting ? r.next_attempt_at.toISOString() : null,
    lastAttemptAt: iso(r.last_attempt_at),
    lastResponseStatus: r.last_response_status,
    lastError: r.last_error,
    lastDurationMs: r.last_duration_ms,
    succeededAt: iso(r.succeeded_at),
    replayCount: r.replay_count,
    createdAt: r.created_at.toISOString(),
  };
}

const uniq = (ids: string[]) => [...new Set(ids.map((i) => i.toLowerCase()))].sort();

/** P3-03: subscription thuộc về app tạo ra nó (app khác → 404); scope webhook:manage. */
@Injectable()
export class WebhookService {
  private readonly box: SecretBox | null;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly access: WarehouseAccessService,
  ) {
    this.box = createSecretBox(config);
  }

  private urlPolicy() {
    return { allowHttp: this.config.WEBHOOK_ALLOW_HTTP, allowPrivateNetworks: this.config.WEBHOOK_ALLOW_PRIVATE_NETWORKS };
  }

  private newSecret(box: SecretBox) {
    const secret = generateWebhookSecret();
    return { secret, secret_ciphertext: box.encrypt(secret), secret_key_version: box.keyVersion, secret_hint: secret.slice(-4) };
  }

  async create(trx: Db, ctx: TenantContext, input: CreateWebhookInput): Promise<MutationResult<WebhookDto>> {
    const box = requireSecretBox(this.box);
    const url = assertAllowedWebhookUrl(input.url, this.urlPolicy()).toString();
    const warehouseIds = input.warehouseIds ? uniq(input.warehouseIds) : null;
    if (warehouseIds) await this.access.assert(trx, ctx, warehouseIds, 'READ');
    // khóa theo (app, tenant) để đếm giới hạn không race
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'webhook:' + ctx.applicationId + ':' + ctx.tenantId}, 0))`.execute(trx);
    const { count } = await trx
      .selectFrom('webhook_subscriptions')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId)
      .where('status', '<>', 'DELETED')
      .executeTakeFirstOrThrow();
    if (Number(count) >= MAX_SUBSCRIPTIONS) throw new DomainError('BUSINESS_RULE_VIOLATION', 'Tối đa ' + MAX_SUBSCRIPTIONS + ' webhook cho mỗi ứng dụng trong tenant');
    const id = uuidv7();
    const { secret, ...enc } = this.newSecret(box);
    const row = await trx
      .insertInto('webhook_subscriptions')
      .values({
        id,
        tenant_id: ctx.tenantId,
        application_id: ctx.applicationId,
        url,
        description: input.description ?? null,
        event_types: [...new Set(input.eventTypes)],
        warehouse_ids: warehouseIds,
        ...enc,
        created_by: actorOf(ctx),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const body = dto(row);
    await writeAudit(trx, ctx, { action: 'webhook.created', resourceType: 'webhook_subscription', resourceId: id, changes: { after: body } });
    return { status: 201, body: { ...body, secret }, storedBody: { ...body, secret: null }, resourceType: 'webhook_subscription', resourceId: id };
  }

  async list(ctx: TenantContext, q: { limit: number; cursor?: string; status?: string }) {
    let query = this.db
      .selectFrom('webhook_subscriptions')
      .selectAll()
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId)
      .where('status', '<>', 'DELETED');
    if (q.status) query = query.where('status', '=', q.status);
    const cursor = decodeCursor(q.cursor);
    if (cursor) query = query.where('id', '<', cursor);
    const rows = await query.orderBy('id', 'desc').limit(q.limit + 1).execute();
    return toPage(rows, q.limit, (r) => r.id, dto);
  }

  async get(ctx: TenantContext, id: string): Promise<WebhookDto> {
    return dto(await this.owned(this.db, ctx, id, false));
  }

  async update(trx: Db, ctx: TenantContext, id: string, input: UpdateWebhookInput): Promise<MutationResult<WebhookDto>> {
    const before = await this.owned(trx, ctx, id, true);
    if (before.version !== input.version) throw new DomainError('VERSION_CONFLICT', 'Webhook đã bị thay đổi bởi request khác', { currentVersion: before.version });
    const patch: Record<string, unknown> = {};
    if (input.url !== undefined) patch.url = assertAllowedWebhookUrl(input.url, this.urlPolicy()).toString();
    if (input.eventTypes !== undefined) patch.event_types = [...new Set(input.eventTypes)];
    if (input.description !== undefined) patch.description = input.description;
    if (input.warehouseIds !== undefined) {
      const w = input.warehouseIds ? uniq(input.warehouseIds) : null;
      if (w) await this.access.assert(trx, ctx, w, 'READ');
      patch.warehouse_ids = w;
    }
    if (input.status !== undefined && input.status !== before.status) {
      patch.status = input.status;
      if (input.status === 'ACTIVE') {
        patch.disabled_reason = null;
        patch.consecutive_failures = 0;
      }
    }
    let secret: string | undefined;
    if (input.rotateSecret) {
      const n = this.newSecret(requireSecretBox(this.box));
      secret = n.secret;
      Object.assign(patch, { secret_ciphertext: n.secret_ciphertext, secret_key_version: n.secret_key_version, secret_hint: n.secret_hint });
    }
    const row = await trx
      .updateTable('webhook_subscriptions')
      .set({ ...patch, version: sql`version + 1` })
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', before.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const body = dto(row);
    await writeAudit(trx, ctx, {
      action: 'webhook.updated',
      resourceType: 'webhook_subscription',
      resourceId: before.id,
      changes: { before: dto(before), after: body, secretRotated: !!input.rotateSecret },
    });
    return secret
      ? { status: 200, body: { ...body, secret }, storedBody: { ...body, secret: null }, resourceType: 'webhook_subscription', resourceId: before.id }
      : { status: 200, body, resourceType: 'webhook_subscription', resourceId: before.id };
  }

  /** Xóa mềm: không nhận event mới, delivery đang chờ không gửi nữa; sau đó GET → 404. */
  async remove(trx: Db, ctx: TenantContext, id: string): Promise<MutationResult<WebhookDto>> {
    const before = await this.owned(trx, ctx, id, true);
    const row = await trx
      .updateTable('webhook_subscriptions')
      .set({ status: 'DELETED', deleted_at: new Date(), version: sql`version + 1` })
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', before.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeAudit(trx, ctx, { action: 'webhook.deleted', resourceType: 'webhook_subscription', resourceId: before.id, changes: { before: dto(before) } });
    return { status: 200, body: dto(row), resourceType: 'webhook_subscription', resourceId: before.id };
  }

  async deliveries(ctx: TenantContext, id: string, q: { limit: number; cursor?: string; status?: string; eventType?: string }) {
    const sub = await this.owned(this.db, ctx, id, false);
    let query = this.db.selectFrom('webhook_deliveries').selectAll().where('tenant_id', '=', ctx.tenantId).where('subscription_id', '=', sub.id);
    if (q.status) query = query.where('status', '=', q.status);
    if (q.eventType) query = query.where('event_type', '=', q.eventType);
    const cursor = decodeCursor(q.cursor);
    if (cursor) query = query.where('id', '<', cursor);
    const rows = await query.orderBy('id', 'desc').limit(q.limit + 1).execute();
    return toPage(rows, q.limit, (r) => r.id, deliveryDto);
  }

  /** Gửi lại một delivery (mọi trạng thái): PENDING, attempt_count = 0, gửi ở lượt dispatcher kế tiếp. */
  async replay(trx: Db, ctx: TenantContext, deliveryId: string): Promise<MutationResult<ReturnType<typeof deliveryDto>>> {
    const id = requireUuid(deliveryId, 'delivery');
    const head = await trx
      .selectFrom('webhook_deliveries as d')
      .innerJoin('webhook_subscriptions as s', (j) => j.onRef('s.tenant_id', '=', 'd.tenant_id').onRef('s.id', '=', 'd.subscription_id'))
      .select(['d.id', 's.status'])
      .where('d.tenant_id', '=', ctx.tenantId)
      .where('d.id', '=', id)
      .where('s.application_id', '=', ctx.applicationId)
      .where('s.status', '<>', 'DELETED')
      .executeTakeFirst();
    if (!head) throw new DomainError('NOT_FOUND', 'Không tìm thấy delivery');
    if (head.status !== 'ACTIVE') throw new DomainError('WEBHOOK_NOT_ACTIVE', 'Webhook đang ' + head.status + ': bật lại (status ACTIVE) trước khi gửi lại', { status: head.status });
    const before = await trx.selectFrom('webhook_deliveries').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    const row = await trx
      .updateTable('webhook_deliveries')
      .set({ status: 'PENDING', attempt_count: 0, next_attempt_at: new Date(), replay_count: sql`replay_count + 1` })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeAudit(trx, ctx, {
      action: 'webhook.delivery_replayed',
      resourceType: 'webhook_delivery',
      resourceId: id,
      changes: { subscriptionId: before.subscription_id, eventId: before.event_id, fromStatus: before.status, attemptCount: before.attempt_count },
    });
    return { status: 200, body: deliveryDto(row), resourceType: 'webhook_delivery', resourceId: id };
  }

  private async owned(db: Db, ctx: TenantContext, rawId: string, lock: boolean): Promise<SubRow> {
    const id = requireUuid(rawId, 'webhook');
    let q = db
      .selectFrom('webhook_subscriptions')
      .selectAll()
      .where('tenant_id', '=', ctx.tenantId)
      .where('application_id', '=', ctx.applicationId)
      .where('id', '=', id)
      .where('status', '<>', 'DELETED');
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 'Không tìm thấy webhook');
    return row;
  }
}
