import { DomainError } from '@inventory-platform/core';

interface PgError {
  code?: unknown;
  constraint?: unknown;
}

/** Lỗi Postgres → mã lỗi ổn định của API (không lộ SQL ra client). */
export function translateDbError(e: unknown): DomainError | null {
  if (!e || typeof e !== 'object') return null;
  const err = e as PgError;
  if (typeof err.code !== 'string' || !/^[0-9A-Z]{5}$/.test(err.code)) return null;
  const constraint = typeof err.constraint === 'string' ? err.constraint : undefined;
  switch (err.code) {
    case '23505':
      if (constraint === 'inventory_serials_item_serial_uq' || constraint === 'inventory_serials_tenant_scope_uq') {
        return new DomainError('SERIAL_ALREADY_EXISTS', 'Serial đã tồn tại', { constraint });
      }
      if (constraint === 'uq_serial_single_active_reservation') {
        return new DomainError('SERIAL_ALREADY_RESERVED', 'Serial đang được giữ bởi reservation khác', { constraint });
      }
      return new DomainError('ALREADY_EXISTS', 'Tài nguyên đã tồn tại', { constraint });
    case '23503':
      return new DomainError('VALIDATION_FAILED', 'Tham chiếu không tồn tại trong tenant', { constraint });
    case '23514':
      if (constraint === 'chk_stock_balance_non_negative') return new DomainError('INSUFFICIENT_STOCK', 'Không đủ tồn kho');
      return new DomainError('BUSINESS_RULE_VIOLATION', 'Vi phạm ràng buộc dữ liệu', { constraint });
    case '22P02':
    case '22007':
    case '22008':
      return new DomainError('VALIDATION_FAILED', 'Định dạng dữ liệu không hợp lệ');
    case '55P03':
    case '57014':
      return new DomainError('LOCK_TIMEOUT', 'Hết thời gian chờ khóa, thử lại với cùng Idempotency-Key');
    case '40P01':
    case '40001':
      return new DomainError('LOCK_TIMEOUT', 'Xung đột giao dịch, thử lại với cùng Idempotency-Key');
    case '57P01':
    case '08006':
    case '08003':
      return new DomainError('SERVICE_UNAVAILABLE', 'Cơ sở dữ liệu tạm thời không khả dụng');
    default:
      return null;
  }
}
