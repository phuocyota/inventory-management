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

export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  version: 1;
  tenantId: string;
  occurredAt: string;
  correlationId?: string;
  data: T;
}
