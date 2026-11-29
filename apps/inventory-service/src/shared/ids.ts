import { randomBytes } from 'node:crypto';
import { DomainError } from '@inventory-platform/core';

/** UUID v7 (RFC 9562): 48 bit thời gian ms + ngẫu nhiên → sắp theo id ≈ theo thời gian tạo (dùng cho cursor). */
export function uuidv7(): string {
  const b = randomBytes(16);
  let ts = Date.now();
  for (let i = 5; i >= 0; i--) {
    b[i] = ts % 256;
    ts = Math.floor(ts / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/** Id trên path không phải UUID → 404 (giống tài nguyên không tồn tại, không lộ thông tin). */
export function requireUuid(v: string, resource = 'tài nguyên'): string {
  if (!isUuid(v)) throw new DomainError('NOT_FOUND', 'Không tìm thấy ' + resource);
  return v.toLowerCase();
}

export function encodeCursor(v: string): string {
  return Buffer.from(v, 'utf8').toString('base64url');
}

export function decodeCursor(c: string | undefined): string | undefined {
  if (!c) return undefined;
  const v = Buffer.from(c, 'base64url').toString('utf8');
  if (!/^[0-9a-f-]{36}$|^\d{1,19}$/i.test(v)) throw new DomainError('VALIDATION_FAILED', 'cursor không hợp lệ');
  return v;
}

export interface Page<T> {
  data: T[];
  page: { nextCursor: string | null; hasMore: boolean };
}

/** rows lấy limit+1 bản ghi để biết còn trang sau. */
export function toPage<R, T>(rows: R[], limit: number, cursorOf: (r: R) => string, map: (r: R) => T): Page<T> {
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];
  return { data: slice.map(map), page: { nextCursor: hasMore && last ? encodeCursor(cursorOf(last)) : null, hasMore } };
}
