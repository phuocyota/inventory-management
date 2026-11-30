import { Inject, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { DomainError } from '@inventory-platform/core';
import type { AppConfig } from '../../config.js';
import type { Db } from '../../db/database.js';
import { CONFIG, DB, LOGGER } from '../../shared/tokens.js';
import type { Logger } from '../logger.js';
import { MemoryRateLimitStore, PostgresRateLimitStore, type RateLimitStore } from './store.js';
import type { RateLimitDecision } from './token-bucket.js';

export function createRateLimitStore(config: AppConfig, db: Db): RateLimitStore {
  return config.RATE_LIMIT_STORE === 'postgres' ? new PostgresRateLimitStore(db) : new MemoryRateLimitStore();
}

/**
 * P3-05: token bucket theo application (applications.rate_limit_per_minute, chung mọi credential/tenant của app)
 * và theo IP cho POST /v1/oauth/token (TOKEN_RATE_LIMIT_PER_MINUTE). Request bị từ chối không tốn token.
 * Store lỗi ⇒ cho qua (fail open) + log warn: rate limit là lớp bảo vệ tải, không phải phân quyền.
 */
@Injectable()
export class RateLimiter {
  readonly store: RateLimitStore;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DB) db: Db,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {
    this.store = createRateLimitStore(config, db);
  }

  get enabled(): boolean {
    return this.config.RATE_LIMIT_ENABLED;
  }

  /** Theo app: đặt header X-RateLimit-*, vượt ⇒ ném RATE_LIMITED (429 + Retry-After). */
  async application(applicationId: string, limitPerMinute: number, res: Response): Promise<void> {
    await this.enforce('app:' + applicationId, limitPerMinute, res, 'Vượt giới hạn ' + limitPerMinute + ' request/phút của ứng dụng');
  }

  async tokenEndpoint(ip: string, res: Response): Promise<void> {
    await this.enforce('token-ip:' + ip, this.config.TOKEN_RATE_LIMIT_PER_MINUTE, res, 'Quá nhiều yêu cầu cấp token từ địa chỉ này');
  }

  private async enforce(key: string, limit: number, res: Response, message: string): Promise<void> {
    if (!this.enabled) return;
    let d: RateLimitDecision;
    try {
      d = await this.store.take(key, limit);
    } catch (err) {
      this.logger.warn({ err, key }, 'rate limit store lỗi: cho qua');
      return;
    }
    res.setHeader('X-RateLimit-Limit', String(d.limit));
    res.setHeader('X-RateLimit-Remaining', String(d.remaining));
    res.setHeader('X-RateLimit-Reset', String(d.resetSeconds));
    if (!d.allowed) {
      throw new DomainError('RATE_LIMITED', message, { limit: d.limit, retryAfterSeconds: d.retryAfterSeconds });
    }
  }
}
