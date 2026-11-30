/** Token bucket thuần: dung lượng = limit/phút, nạp đều limit/60 token mỗi giây (SECURITY_DESIGN §6). */
export interface BucketState {
  tokens: number;
  /** epoch ms lần cập nhật cuối */
  at: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  /** token nguyên còn lại sau request này */
  remaining: number;
  /** số giây tới khi bucket đầy lại (X-RateLimit-Reset) */
  resetSeconds: number;
  /** số giây nên đợi trước khi thử lại (Retry-After); 0 khi allowed */
  retryAfterSeconds: number;
}

export function perSecond(limitPerMinute: number): number {
  return limitPerMinute / 60;
}

/** Nạp theo thời gian trôi qua rồi lấy 1 token nếu đủ. Đồng hồ lùi coi như không trôi. */
export function takeToken(state: BucketState | undefined, now: number, limitPerMinute: number): { state: BucketState; allowed: boolean } {
  const capacity = limitPerMinute;
  const at = state ? Math.max(state.at, now) : now;
  const tokens = state ? Math.min(capacity, state.tokens + ((at - state.at) / 1000) * perSecond(limitPerMinute)) : capacity;
  const allowed = tokens >= 1;
  return { state: { tokens: allowed ? tokens - 1 : tokens, at }, allowed };
}

/** Diễn giải số token còn lại (sau khi lấy) thành header. */
export function decision(allowed: boolean, tokens: number, limitPerMinute: number): RateLimitDecision {
  const rate = perSecond(limitPerMinute);
  const t = Math.max(0, Math.min(limitPerMinute, tokens));
  return {
    allowed,
    limit: limitPerMinute,
    remaining: Math.floor(t),
    resetSeconds: Math.ceil((limitPerMinute - t) / rate),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((1 - t) / rate)),
  };
}
