export const EVENT_TYPES = [
  'inventory.item.created',
  'inventory.stock.imported',
  'inventory.stock.exported',
  'inventory.stock.transferred',
  'inventory.stock.adjusted',
  'inventory.stock.low',
  'inventory.stock.out_of_stock',
  'inventory.document.reversed',
  'inventory.batch.status_changed',
  'inventory.batch.expired',
  'inventory.reservation.created',
  'inventory.reservation.confirmed',
  'inventory.reservation.released',
  'inventory.reservation.expired',
  'inventory.stocktaking.completed',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Mẫu đăng ký webhook: tên event chính xác, '<prefix>.*' (vd 'inventory.stock.*' khớp mọi event bắt đầu bằng 'inventory.stock.')
 * hoặc '*' (mọi event).
 */
export function eventTypeMatches(pattern: string, type: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

/** Mẫu hợp lệ = '*' hoặc khớp ít nhất một event đã biết (chặn lỗi chính tả). */
export function isKnownEventPattern(pattern: string): boolean {
  if (pattern !== '*' && pattern.includes('*') && !/^[a-z_.]+\.\*$/.test(pattern)) return false;
  return EVENT_TYPES.some((t) => eventTypeMatches(pattern, t));
}

export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  version: 1;
  tenantId: string;
  occurredAt: string;
  correlationId?: string;
  data: T;
}
