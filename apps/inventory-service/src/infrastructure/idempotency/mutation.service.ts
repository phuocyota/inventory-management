import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { createHash } from 'node:crypto';
import { DomainError, stableJson } from '@inventory-platform/core';
import type { AppConfig } from '../../config.js';
import type { Db } from '../../db/database.js';
import type { TenantContext } from '../../shared/context.js';
import { CONFIG, DB } from '../../shared/tokens.js';

export interface MutationRequest {
  method: string;
  path: string;
  idempotencyKey: string | undefined;
  body: unknown;
}

export interface MutationResult<T> {
  status: number;
  body: T;
  resourceType?: string;
  resourceId?: string;
  /** Bản lưu vào idempotency_keys thay cho body (vd bỏ secret chỉ trả một lần); replay trả bản này. */
  storedBody?: unknown;
}

/**
 * Một mutation = một transaction: idempotency lock → use case → lưu response vào idempotency_keys → COMMIT.
 * Lỗi bất kỳ ⇒ ROLLBACK toàn bộ, key KHÔNG được lưu (client retry được) — case 2, 12.
 */
@Injectable()
export class MutationService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async run<T>(
    ctx: TenantContext,
    req: MutationRequest,
    fn: (trx: Db) => Promise<MutationResult<T>>,
  ): Promise<{ status: number; body: T; replayed: boolean }> {
    const key = req.idempotencyKey?.trim();
    if (!key) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED', 'Thiếu header Idempotency-Key');
    if (key.length > 255) throw new DomainError('VALIDATION_FAILED', 'Idempotency-Key tối đa 255 ký tự');
    const hash = createHash('sha256')
      .update(stableJson({ tenantId: ctx.tenantId, method: req.method, path: req.path, body: req.body ?? null }))
      .digest('hex');

    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('lock_timeout', ${String(this.config.LOCK_TIMEOUT_MS) + 'ms'}, true)`.execute(trx);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'idem:' + ctx.applicationId + ':' + key}, 0))`.execute(trx);
      const existing = await trx
        .selectFrom('idempotency_keys')
        .select(['request_hash', 'response_status', 'response_body', 'expires_at'])
        .where('application_id', '=', ctx.applicationId)
        .where('idempotency_key', '=', key)
        .executeTakeFirst();
      if (existing) {
        if (existing.expires_at.getTime() > Date.now()) {
          if (existing.request_hash !== hash) {
            throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key đã được dùng cho một request khác');
          }
          return { status: existing.response_status, body: existing.response_body as T, replayed: true };
        }
        await trx
          .deleteFrom('idempotency_keys')
          .where('application_id', '=', ctx.applicationId)
          .where('idempotency_key', '=', key)
          .execute();
      }

      const result = await fn(trx);
      const body = JSON.parse(JSON.stringify(result.body)) as T;
      await trx
        .insertInto('idempotency_keys')
        .values({
          application_id: ctx.applicationId,
          idempotency_key: key,
          tenant_id: ctx.tenantId,
          request_method: req.method,
          request_path: req.path.slice(0, 256),
          request_hash: hash,
          response_status: result.status,
          response_body: JSON.stringify(result.storedBody !== undefined ? result.storedBody : body),
          resource_type: result.resourceType ?? null,
          resource_id: result.resourceId ?? null,
          expires_at: new Date(Date.now() + this.config.IDEMPOTENCY_TTL_HOURS * 3600_000),
        })
        .execute();
      return { status: result.status, body, replayed: false };
    });
  }

  /** Job dọn key hết hạn. */
  async purgeExpired(): Promise<number> {
    const r = await this.db.deleteFrom('idempotency_keys').where('expires_at', '<', new Date()).executeTakeFirst();
    return Number(r.numDeletedRows);
  }
}
