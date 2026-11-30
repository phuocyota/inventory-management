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
  /** P3-03: khóa AES-256-GCM mã hóa secret webhook — 32 byte base64 (openssl rand -base64 32). Thiếu ⇒ API webhook trả 503. */
  INVENTORY_MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'phải là 32 byte dạng base64')
    .optional(),
  INVENTORY_MASTER_KEY_VERSION: z.coerce.number().int().min(1).default(1),
  /** Chu kỳ dispatcher (ms); 0 = tắt. */
  WEBHOOK_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(0).max(60000).default(1000),
  WEBHOOK_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(10000),
  /** Số lần gửi tối đa của một delivery trước khi DEAD. */
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(30).default(10),
  /** Subscription → DISABLED sau N lần thất bại liên tiếp; 0 = không bao giờ. */
  WEBHOOK_DISABLE_AFTER_FAILURES: z.coerce.number().int().min(0).default(50),
  /** Cho phép URL http:// (mặc định chỉ https). */
  WEBHOOK_ALLOW_HTTP: bool.default(false),
  /** Cho phép gửi tới IP private/loopback/link-local (cùng Docker network). Mặc định chặn (SSRF guard). */
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: bool.default(false),
  TRUST_PROXY: bool.default(false),
  /** P3-05: token bucket theo app (applications.rate_limit_per_minute) + theo IP cho /v1/oauth/token. */
  RATE_LIMIT_ENABLED: bool.default(true),
  /** memory = mỗi instance API đếm riêng; postgres = dùng chung (bảng UNLOGGED rate_limit_buckets) khi chạy nhiều instance. */
  RATE_LIMIT_STORE: z.enum(['memory', 'postgres']).default('memory'),
  /** Giới hạn request POST /v1/oauth/token mỗi phút theo IP (ngoài khóa 15 phút sau 10 lần sai theo IP + client_id). */
  TOKEN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100000).default(30),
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
