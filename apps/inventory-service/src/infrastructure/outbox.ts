import type { EventEnvelope, EventType } from '@inventory-platform/contracts';
import type { Db } from '../db/database.js';
import { uuidv7 } from '../shared/ids.js';

/** Ghi event vào outbox trong cùng transaction (Phase 3 mới có dispatcher gửi webhook). */
export async function writeOutbox(
  trx: Db,
  e: { tenantId: string; type: EventType; aggregateType: string; aggregateId: string; data: unknown; correlationId?: string | null },
): Promise<void> {
  const id = uuidv7();
  const occurredAt = new Date();
  const envelope: EventEnvelope = {
    id,
    type: e.type,
    version: 1,
    tenantId: e.tenantId,
    occurredAt: occurredAt.toISOString(),
    ...(e.correlationId ? { correlationId: e.correlationId } : {}),
    data: e.data,
  };
  await trx
    .insertInto('outbox_events')
    .values({
      id,
      tenant_id: e.tenantId,
      event_type: e.type,
      aggregate_type: e.aggregateType,
      aggregate_id: e.aggregateId,
      payload: JSON.stringify(envelope),
      correlation_id: e.correlationId ?? null,
      occurred_at: occurredAt,
    })
    .execute();
}
