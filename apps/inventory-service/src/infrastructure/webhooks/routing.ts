import { eventTypeMatches } from '@inventory-platform/contracts';

/** Kho liên quan tới event: warehouseId / sourceWarehouseId / targetWarehouseId / lines[].warehouseId / warehouses[].warehouseId. */
export function eventWarehouseIds(data: unknown): string[] {
  const out = new Set<string>();
  if (!data || typeof data !== 'object') return [];
  const d = data as Record<string, unknown>;
  for (const k of ['warehouseId', 'sourceWarehouseId', 'targetWarehouseId']) if (typeof d[k] === 'string') out.add(d[k] as string);
  for (const k of ['lines', 'warehouses']) {
    const arr = d[k];
    if (Array.isArray(arr)) for (const x of arr) if (x && typeof (x as { warehouseId?: unknown }).warehouseId === 'string') out.add((x as { warehouseId: string }).warehouseId);
  }
  return [...out];
}

export type WarehouseScope = 'ALL' | ReadonlySet<string>;

/** Kho subscriber được thấy = (kho app có READ) ∩ (warehouse_ids của subscription, null = không lọc). */
export function subscriberScope(appReadable: WarehouseScope, subscriptionWarehouses: readonly string[] | null): WarehouseScope {
  if (!subscriptionWarehouses) return appReadable;
  if (appReadable === 'ALL') return new Set(subscriptionWarehouses);
  return new Set(subscriptionWarehouses.filter((w) => appReadable.has(w)));
}

const inScope = (scope: WarehouseScope, w: string) => scope === 'ALL' || scope.has(w);

/**
 * Event có được gửi cho subscription không. Event không gắn kho (item.created, batch.status_changed) là event cấp tenant
 * → gửi cho mọi subscription khớp loại. Event có kho → cần giao ≠ ∅ với phạm vi subscriber.
 */
export function shouldDeliver(eventTypes: readonly string[], scope: WarehouseScope, type: string, data: unknown): boolean {
  if (!eventTypes.some((p) => eventTypeMatches(p, type))) return false;
  const whs = eventWarehouseIds(data);
  return !whs.length || whs.some((w) => inScope(scope, w));
}

/**
 * Bản payload riêng cho subscriber: bỏ dòng/kho ngoài phạm vi (chuyển kho sang kho app không có quyền chỉ thấy chân của mình)
 * và thay externalProductId bằng mapping của CHÍNH app nhận (mapping thuộc về app — SECURITY_DESIGN §3).
 */
export function redactEventData(data: unknown, scope: WarehouseScope, mappings: ReadonlyMap<string, string[]>): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const d = { ...(data as Record<string, unknown>) };
  if (Array.isArray(d.lines)) {
    d.lines = (d.lines as Record<string, unknown>[])
      .filter((l) => typeof l?.warehouseId !== 'string' || inScope(scope, l.warehouseId as string))
      .map((l) => {
        if (!l || typeof l !== 'object' || typeof l.itemId !== 'string') return l;
        const mine = mappings.get(l.itemId as string) ?? [];
        const out: Record<string, unknown> = { ...l, externalProductIds: mine };
        if ('externalProductId' in l) out.externalProductId = typeof l.externalProductId === 'string' && mine.includes(l.externalProductId) ? l.externalProductId : (mine[0] ?? null);
        return out;
      });
  }
  if (Array.isArray(d.warehouses)) {
    d.warehouses = (d.warehouses as Record<string, unknown>[]).filter((w) => typeof w?.warehouseId !== 'string' || inScope(scope, w.warehouseId as string));
  }
  if (typeof d.itemId === 'string') d.externalProductIds = mappings.get(d.itemId) ?? [];
  return d;
}

/** itemId xuất hiện trong payload (để tra mapping của app nhận). */
export function eventItemIds(data: unknown): string[] {
  const out = new Set<string>();
  if (!data || typeof data !== 'object') return [];
  const d = data as Record<string, unknown>;
  if (typeof d.itemId === 'string') out.add(d.itemId);
  if (Array.isArray(d.lines)) for (const l of d.lines) if (l && typeof (l as { itemId?: unknown }).itemId === 'string') out.add((l as { itemId: string }).itemId);
  return [...out];
}

/** Lịch retry (giây) sau lần thất bại thứ n: 1m, 5m, 30m, 2h, 12h, rồi 24h; jitter ±20%. */
const SCHEDULE = [60, 300, 1800, 7200, 43200, 86400];
export function backoffSeconds(failedAttempts: number, random: () => number = Math.random): number {
  const base = SCHEDULE[Math.min(Math.max(failedAttempts, 1), SCHEDULE.length) - 1]!;
  return Math.round(base * (0.8 + 0.4 * random()));
}
