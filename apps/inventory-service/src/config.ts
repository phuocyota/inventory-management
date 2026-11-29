import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const schema = z.object({
  DATABASE_URL: z.string().min(1, 'bắt buộc'),
  INVENTORY_JWT_SECRET: z.string().min(32, 'tối thiểu 32 ký tự'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  ROLE: z.enum(['api', 'worker']).default('api'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3100),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(168),
  AUTH_CACHE_TTL_MS: z.coerce.number().int().min(0).max(60000).default(30000),
  /** TTL tối đa của reservation (giây). */
  RESERVATION_MAX_TTL_SECONDS: z.coerce.number().int().min(60).max(30 * 24 * 3600).default(86400),
  /** Chu kỳ job hết hạn reservation (giây); 0 = tắt. */
  RESERVATION_EXPIRY_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  RESERVATION_EXPIRY_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).default(200),
  /** Chu kỳ job phát hiện lô hết hạn (phút); 0 = tắt. Ngày tính theo timezone từng tenant. */
  BATCH_EXPIRY_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).default(60),
  RECONCILIATION_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(1440),
  TRUST_PROXY: bool.default(false),
});

export type AppConfig = z.infer<typeof schema>;

/** Đọc và kiểm tra cấu hình khi khởi động: thiếu/sai là dừng ngay (fail fast). */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const r = schema.safeParse(cleaned);
  if (!r.success) {
    const msg = r.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ');
    throw new Error('Cấu hình không hợp lệ: ' + msg);
  }
  return r.data;
}
