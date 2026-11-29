import { sql } from 'kysely';
import { localDate } from '@inventory-platform/core';
import type { Db } from '../../db/database.js';
import { systemClock, type Clock } from '../../shared/clock.js';
import { n } from '../../shared/numbers.js';
import { writeOutbox } from '../outbox.js';

export interface BatchExpiryOptions {
  clock?: Clock;
  /** Số lô tối đa mỗi transaction. */
  batchSize?: number;
  /** Số transaction tối đa mỗi tenant trong một lượt (xả backlog). */
  maxRoundsPerTenant?: number;
}

export interface BatchExpiryResult {
  tenants: number;
  /** Lô được đánh dấu hết hạn trong lượt này (có hoặc không phát event). */
  marked: number;
  /** batchId đã phát inventory.batch.expired. */
  emitted: string[];
  failed: { tenantId: string; error: string }[];
}

interface MarkedRow {
  batch_id: string;
  item_id: string;
  sku: string;
  batch_number: string;
  expires_on: string;
  status: string;
  event_emitted: boolean;
}

/**
 * P2-09: lô có expires_on < ngày hiện tại theo timezone tenant (cùng định nghĩa "hết hạn" với isExpired) và chưa CLOSED
 * → đánh dấu vào batch_expiry_notifications và phát `inventory.batch.expired` đúng 1 lần/lô.
 *
 * - Chống trùng: INSERT … ON CONFLICT DO NOTHING RETURNING trên PK (tenant_id, batch_id); event chỉ phát cho hàng chính
 *   transaction này chèn được. Hai worker cùng chạy: bên sau chờ unique conflict tới khi bên trước commit rồi bỏ qua.
 * - Không khóa item/balance (chỉ đọc tồn để làm payload) ⇒ không tham gia thứ tự khóa của posting, không deadlock.
 * - Lô hết hạn mà không còn on_hand/reserved ở kho nào: chỉ đánh dấu (event_emitted = false), không phát event.
 * - "Hằng ngày theo timezone": job chạy định kỳ (mặc định mỗi giờ), mỗi tenant tính ngày riêng ⇒ lô được phát hiện
 *   trong lượt đầu tiên sau nửa đêm giờ tenant của ngày sau expires_on. Tenant không ACTIVE bị bỏ qua (xử lý khi bật lại).
 */
export class BatchExpiryJob {
  private readonly clock: Clock;
  private readonly batchSize: number;
  private readonly maxRounds: number;

  constructor(
    private readonly db: Db,
    opts: BatchExpiryOptions = {},
  ) {
    this.clock = opts.clock ?? systemClock;
    this.batchSize = opts.batchSize ?? 500;
    this.maxRounds = opts.maxRoundsPerTenant ?? 20;
  }

  async runOnce(tenantId?: string): Promise<BatchExpiryResult> {
    const now = this.clock.now();
    let q = this.db.selectFrom('tenants').select(['id', 'timezone']).where('status', '=', 'ACTIVE');
    if (tenantId) q = q.where('id', '=', tenantId);
    const tenants = await q.orderBy('id').execute();
    const result: BatchExpiryResult = { tenants: tenants.length, marked: 0, emitted: [], failed: [] };
    for (const t of tenants) {
      try {
        const today = localDate(now, t.timezone);
        for (let round = 0; round < this.maxRounds; round++) {
          const rows = await this.markChunk(t.id, today);
          result.marked += rows.length;
          result.emitted.push(...rows.filter((r) => r.event_emitted).map((r) => r.batch_id));
          if (rows.length < this.batchSize) break;
        }
      } catch (e) {
        result.failed.push({ tenantId: t.id, error: (e as Error).message });
      }
    }
    return result;
  }

  private markChunk(t: string, today: string): Promise<MarkedRow[]> {
    return this.db.transaction().execute(async (trx) => {
      const marked = (
        await sql<MarkedRow>`
          WITH cand AS (
            SELECT b.id, b.item_id, b.batch_number, b.expires_on, b.status,
                   EXISTS (SELECT 1 FROM stock_balances sb
                           WHERE sb.tenant_id = b.tenant_id AND sb.batch_id = b.id AND (sb.on_hand <> 0 OR sb.reserved <> 0)) AS has_stock
            FROM inventory_batches b
            WHERE b.tenant_id = ${t}::uuid
              AND b.expires_on IS NOT NULL AND b.expires_on < ${today}::date AND b.status <> 'CLOSED'
              AND NOT EXISTS (SELECT 1 FROM batch_expiry_notifications x WHERE x.tenant_id = b.tenant_id AND x.batch_id = b.id)
            ORDER BY b.expires_on, b.id
            LIMIT ${this.batchSize}
          ), ins AS (
            INSERT INTO batch_expiry_notifications (tenant_id, batch_id, expires_on, detected_on, event_emitted)
            SELECT ${t}::uuid, id, expires_on, ${today}::date, has_stock FROM cand
            ON CONFLICT DO NOTHING
            RETURNING batch_id, event_emitted
          )
          SELECT ins.batch_id, c.item_id, i.sku, c.batch_number, c.expires_on, c.status, ins.event_emitted
          FROM ins
          JOIN cand c ON c.id = ins.batch_id
          JOIN inventory_items i ON i.tenant_id = ${t}::uuid AND i.id = c.item_id
          ORDER BY c.expires_on, c.id`.execute(trx)
      ).rows;
      const emit = marked.filter((m) => m.event_emitted);
      if (!emit.length) return marked;

      const balances = await trx
        .selectFrom('stock_balances as sb')
        .innerJoin('warehouses as w', (j) => j.onRef('w.tenant_id', '=', 'sb.tenant_id').onRef('w.id', '=', 'sb.warehouse_id'))
        .select(['sb.batch_id', 'sb.warehouse_id', 'w.code as warehouse_code', 'sb.on_hand', 'sb.reserved'])
        .where('sb.tenant_id', '=', t)
        .where(
          'sb.batch_id',
          'in',
          emit.map((m) => m.batch_id),
        )
        .where((eb) => eb.or([eb('sb.on_hand', '<>', '0'), eb('sb.reserved', '<>', '0')]))
        .orderBy('sb.warehouse_id')
        .execute();
      for (const m of emit) {
        const mine = balances.filter((b) => b.batch_id === m.batch_id);
        await writeOutbox(trx, {
          tenantId: t,
          type: 'inventory.batch.expired',
          aggregateType: 'batch',
          aggregateId: m.batch_id,
          data: {
            batchId: m.batch_id,
            itemId: m.item_id,
            sku: m.sku,
            batchNumber: m.batch_number,
            expiresOn: m.expires_on,
            detectedOn: today,
            status: m.status,
            warehouses: mine.map((b) => ({ warehouseId: b.warehouse_id, warehouseCode: b.warehouse_code, onHand: n(b.on_hand), reserved: n(b.reserved) })),
          },
        });
      }
      return marked;
    });
  }
}
