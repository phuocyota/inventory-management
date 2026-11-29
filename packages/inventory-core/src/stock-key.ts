export interface StockKey {
  warehouseId: string;
  locationId: string | null;
  itemId: string;
  batchId: string | null;
}

export function stockKeyString(k: StockKey): string {
  return [k.warehouseId, k.locationId ?? '-', k.itemId, k.batchId ?? '-'].join('|');
}
