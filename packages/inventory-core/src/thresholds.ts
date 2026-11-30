import type { Qty } from './decimal.js';

/** Vượt ngưỡng xuống: trước ≥ ngưỡng, sau < ngưỡng. Ngưỡng null/undefined = tắt. */
export function crossedBelow(before: Qty, after: Qty, threshold: Qty | null | undefined): boolean {
  if (!threshold) return false;
  return before.gte(threshold) && after.lt(threshold);
}

/** Hết hàng: trước > 0, sau ≤ 0. */
export function becameOutOfStock(before: Qty, after: Qty): boolean {
  return before.gt(0) && after.lte(0);
}

export type StockLevelEvent = 'OUT_OF_STOCK' | 'LOW';

/**
 * Sự kiện mức tồn cho một (kho, item) sau một lần ghi sổ, tính trên TỔNG on_hand của cặp (mọi location/lô),
 * so trước ↔ sau của cả chứng từ (không theo từng dòng). Chỉ phát khi VƯỢT xuống — dao động dưới ngưỡng không phát lại.
 * Hết hàng ưu tiên hơn low (rơi thẳng từ ≥ ngưỡng xuống 0 chỉ phát OUT_OF_STOCK).
 */
export function stockLevelEvent(before: Qty, after: Qty, threshold: Qty | null | undefined): StockLevelEvent | null {
  if (becameOutOfStock(before, after)) return 'OUT_OF_STOCK';
  if (crossedBelow(before, after, threshold)) return 'LOW';
  return null;
}
