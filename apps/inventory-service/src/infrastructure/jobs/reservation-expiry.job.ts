import { sql } from 'kysely';
import type { ReservationStatus } from '@inventory-platform/contracts';
import { assertReservationTransition } from '@inventory-platform/core';
import { lockItemsInOrder } from '../../application/posting.service.js';
import { loadReservations, releaseReservationHolds, writeReservationEvent } from '../../application/reservation.service.js';
import type { Db } from '../../db/database.js';
import { systemClock, type Clock } from '../../shared/clock.js';
import { writeAudit } from '../audit.js';

export interface ReservationExpiryOptions {
  clock?: Clock;
  /** Số reservation tối đa mỗi lượt quét. */
  batchSize?: number;
  lockTimeoutMs?: number;
}

export interface ReservationExpiryResult {
  /** Số ứng viên đọc được (ACTIVE và expires_at ≤ now). */
  scanned: number;
  expired: string[];
  /** Worker khác đang xử lý, hoặc đã confirm/release trước khi khóa được. */
  skipped: number;
  failed: { reservationId: string; error: string }[];
}

const ACTOR = 'system:reservation-expiry';

/**
 * P2-06: ACTIVE quá hạn → EXPIRED, trả reserved + serial RESERVED → IN_STOCK, event inventory.reservation.expired.
 *
 * Không dùng `FOR UPDATE SKIP LOCKED` trên stock_reservations khi quét: khóa hàng reservation trước khóa item sẽ ngược
 * thứ tự khóa chuẩn (item → balance → serial → reservation) của confirm/release ⇒ deadlock. Thay vào đó:
 * 1. quét ứng viên không khóa (index stock_reservations_expiry_idx);
 * 2. mỗi reservation một transaction: `pg_try_advisory_xact_lock` theo reservation (không gian khóa 2 khóa int, tách với
 *    khóa item) — worker khác đang giữ thì bỏ qua (tương đương SKIP LOCKED, 2 worker không xử lý trùng);
 * 3. khóa item → FOR UPDATE reservation → kiểm lại ACTIVE + đã quá hạn → releaseReservationHolds → EXPIRED.
 * Lỗi của một reservation không chặn các reservation khác (lượt sau thử lại).
 */
export class ReservationExpiryJob {
  private readonly clock: Clock;
  private readonly batchSize: number;
  private readonly lockTimeoutMs: number;

  constructor(
    private readonly db: Db,
    opts: ReservationExpiryOptions = {},
  ) {
    this.clock = opts.clock ?? systemClock;
    this.batchSize = opts.batchSize ?? 100;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 5000;
  }

  async runOnce(): Promise<ReservationExpiryResult> {
    const now = this.clock.now();
    const candidates = await this.db
      .selectFrom('stock_reservations')
      .select(['id', 'tenant_id'])
      .where('status', '=', 'ACTIVE')
      .where('expires_at', '<=', now)
      .orderBy('expires_at')
      .orderBy('id')
      .limit(this.batchSize)
      .execute();
    const result: ReservationExpiryResult = { scanned: candidates.length, expired: [], skipped: 0, failed: [] };
    for (const c of candidates) {
      try {
        if (await this.expireOne(c.tenant_id, c.id, now)) result.expired.push(c.id);
        else result.skipped++;
      } catch (e) {
        result.failed.push({ reservationId: c.id, error: (e as Error).message });
      }
    }
    return result;
  }

  /** true nếu chính lượt này chuyển reservation sang EXPIRED. */
  private expireOne(t: string, id: string, now: Date): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('lock_timeout', ${String(this.lockTimeoutMs) + 'ms'}, true)`.execute(trx);
      const got = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext('reservation-expiry'), hashtext(${id}::text)) AS ok`.execute(trx);
      if (!got.rows[0]?.ok) return false;

      const lines = await trx
        .selectFrom('stock_reservation_lines')
        .selectAll()
        .where('tenant_id', '=', t)
        .where('reservation_id', '=', id)
        .orderBy('line_no')
        .orderBy('allocation_no')
        .execute();
      await lockItemsInOrder(trx, t, lines.map((l) => l.item_id));
      const r = await trx
        .selectFrom('stock_reservations')
        .select(['status', 'expires_at', 'application_id'])
        .where('tenant_id', '=', t)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (r.status !== 'ACTIVE' || r.expires_at.getTime() > now.getTime()) return false;
      assertReservationTransition(r.status as ReservationStatus, 'EXPIRE', r.expires_at, now);

      await releaseReservationHolds(trx, t, id, lines);
      await trx
        .updateTable('stock_reservations')
        .set({ status: 'EXPIRED', closed_at: now, version: sql`version + 1` })
        .where('tenant_id', '=', t)
        .where('id', '=', id)
        .execute();
      const [dto] = await loadReservations(trx, t, [id]);
      await writeAudit(trx, null, {
        action: 'reservation.expired',
        resourceType: 'stock_reservation',
        resourceId: id,
        tenantId: t,
        applicationId: r.application_id,
        actor: ACTOR,
        changes: { status: { from: 'ACTIVE', to: 'EXPIRED' }, expiresAt: r.expires_at.toISOString() },
      });
      await writeReservationEvent(trx, t, 'inventory.reservation.expired', dto!, null);
      return true;
    });
  }
}
