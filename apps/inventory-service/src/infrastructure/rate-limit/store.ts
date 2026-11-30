import { sql } from 'kysely';
import type { Db } from '../../db/database.js';
import { systemClock, type Clock } from '../../shared/clock.js';
import { decision, perSecond, takeToken, type BucketState, type RateLimitDecision } from './token-bucket.js';

export interface RateLimitStore {
  take(key: string, limitPerMinute: number): Promise<RateLimitDecision>;
  /** Xóa bucket không dùng (bucket vắng = đầy). */
  purge?(): Promise<number>;
}

const MAX_KEYS = 50_000;

/** Một instance API: bộ đếm trong RAM. Nhiều instance ⇒ mỗi instance giới hạn riêng (dùng PostgresRateLimitStore). */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, BucketState & { limit: number }>();

  constructor(private readonly clock: Clock = systemClock) {}

  async take(key: string, limitPerMinute: number): Promise<RateLimitDecision> {
    const now = this.clock.now().getTime();
    if (this.buckets.size >= MAX_KEYS && !this.buckets.has(key)) this.evictFull(now);
    const r = takeToken(this.buckets.get(key), now, limitPerMinute);
    this.buckets.set(key, { ...r.state, limit: limitPerMinute });
    return decision(r.allowed, r.state.tokens, limitPerMinute);
  }

  /** Bucket đã nạp đầy tương đương không có ⇒ xóa an toàn; vẫn đầy chỗ thì xóa bớt cũ nhất (Map giữ thứ tự chèn). */
  private evictFull(now: number): void {
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((now - b.at) / 1000) * perSecond(b.limit) >= b.limit) this.buckets.delete(k);
    }
    if (this.buckets.size >= MAX_KEYS) {
      let n = Math.ceil(MAX_KEYS / 10);
      for (const k of this.buckets.keys()) {
        if (n-- <= 0) break;
        this.buckets.delete(k);
      }
    }
  }

  async purge(): Promise<number> {
    const before = this.buckets.size;
    this.evictFull(this.clock.now().getTime());
    return before - this.buckets.size;
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** Store dùng chung giữa nhiều instance (migrations/0202_rate_limits.sql), mỗi request 1 câu SQL. */
export class PostgresRateLimitStore implements RateLimitStore {
  constructor(private readonly db: Db) {}

  async take(key: string, limitPerMinute: number): Promise<RateLimitDecision> {
    const r = await sql<{ allowed: boolean; tokens: number }>`SELECT allowed, tokens FROM rate_limit_take(${key}, ${limitPerMinute}::float8, ${perSecond(limitPerMinute)}::float8)`.execute(this.db);
    const row = r.rows[0]!;
    return decision(row.allowed, Number(row.tokens), limitPerMinute);
  }

  /** Mọi bucket (dung lượng = limit/phút) đầy lại sau ≤ 60s không dùng ⇒ xóa hàng idle > 10 phút là an toàn. */
  async purge(): Promise<number> {
    const r = await sql`DELETE FROM rate_limit_buckets WHERE updated_at < now() - interval '10 minutes'`.execute(this.db);
    return Number(r.numAffectedRows ?? 0);
  }
}
