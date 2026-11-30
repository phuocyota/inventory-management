import type { ErrorCode, InsufficientStockLine } from '@inventory-platform/contracts';

/** Mã lỗi phía client (không có response hợp lệ từ server). */
export type ClientErrorCode = 'NETWORK_ERROR' | 'TIMEOUT' | 'ABORTED' | 'INVALID_RESPONSE';
export type InventoryErrorCode = ErrorCode | ClientErrorCode;

export interface InventoryErrorInit {
  code: InventoryErrorCode;
  message: string;
  /** HTTP status; 0 khi không có response (mạng, timeout, hủy). */
  status: number;
  requestId?: string;
  details?: unknown;
  retryable?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

/** SDK_DESIGN §6. Không bao giờ chứa secret/token (message lấy từ server hoặc do SDK tự viết). */
export class InventoryError extends Error {
  readonly code: InventoryErrorCode;
  readonly status: number;
  readonly requestId?: string;
  readonly details?: unknown;
  readonly retryable: boolean;
  /** Từ header Retry-After (429/503). */
  readonly retryAfterMs?: number;

  constructor(init: InventoryErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = new.target.name;
    this.code = init.code;
    this.status = init.status;
    this.requestId = init.requestId;
    this.details = init.details;
    this.retryable = init.retryable ?? isRetryableStatus(init.status);
    this.retryAfterMs = init.retryAfterMs;
  }

  toJSON() {
    return { name: this.name, code: this.code, status: this.status, message: this.message, requestId: this.requestId, details: this.details, retryable: this.retryable };
  }
}

export class InventoryValidationError extends InventoryError {} // 400
export class InventoryAuthError extends InventoryError {} // 401/403
export class InventoryNotFoundError extends InventoryError {} // 404
export class InventoryConflictError extends InventoryError {} // 409
export class InventoryBusinessRuleError extends InventoryError {} // 422
export class InsufficientStockError extends InventoryConflictError {
  readonly lines: InsufficientStockLine[];
  constructor(init: InventoryErrorInit) {
    super(init);
    const lines = (init.details as { lines?: unknown } | undefined)?.lines;
    this.lines = Array.isArray(lines) ? (lines as InsufficientStockLine[]) : [];
  }
}
export class InventoryRateLimitError extends InventoryError {} // 429
export class InventoryUnavailableError extends InventoryError {} // 5xx, mạng, timeout, hủy

/** Status được retry (SDK_DESIGN §5): 408, 429, 502, 503, 504. 500 không retry. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

function fallbackCode(status: number): ErrorCode {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'SCOPE_MISSING';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'BUSINESS_RULE_VIOLATION';
  if (status === 422) return 'BUSINESS_RULE_VIOLATION';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 502 && status <= 504) return 'SERVICE_UNAVAILABLE';
  if (status >= 400 && status < 500) return 'VALIDATION_FAILED';
  return 'INTERNAL_ERROR';
}

/** Retry-After: số giây hoặc HTTP-date → ms (≥ 0). */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

export function createError(init: InventoryErrorInit): InventoryError {
  const s = init.status;
  if (init.code === 'INSUFFICIENT_STOCK') return new InsufficientStockError(init);
  if (s === 400) return new InventoryValidationError(init);
  if (s === 401 || s === 403) return new InventoryAuthError(init);
  if (s === 404) return new InventoryNotFoundError(init);
  if (s === 409) return new InventoryConflictError(init);
  if (s === 422) return new InventoryBusinessRuleError(init);
  if (s === 429) return new InventoryRateLimitError(init);
  if (s >= 500 || s === 0 || s === 408) return new InventoryUnavailableError(init);
  return new InventoryError(init);
}

/** Response lỗi → InventoryError. Body chuẩn: { error: { code, message, details?, requestId? } }; body khác (proxy) suy theo status. */
export function errorFromResponse(status: number, body: string, headers: Record<string, string>, sentRequestId: string, nowMs: number): InventoryError {
  let parsed: { code?: unknown; message?: unknown; details?: unknown; requestId?: unknown } | undefined;
  try {
    const json = JSON.parse(body) as { error?: unknown };
    if (json && typeof json === 'object' && json.error && typeof json.error === 'object') parsed = json.error as typeof parsed;
  } catch {
    parsed = undefined;
  }
  const code = typeof parsed?.code === 'string' ? (parsed.code as ErrorCode) : fallbackCode(status);
  const message = typeof parsed?.message === 'string' ? parsed.message : 'HTTP ' + status;
  const requestId = typeof parsed?.requestId === 'string' ? parsed.requestId : (headers['x-request-id'] ?? sentRequestId);
  return createError({ code, message, status, requestId, details: parsed?.details, retryAfterMs: parseRetryAfter(headers['retry-after'], nowMs) });
}
