import type { DocumentType, MasterStatus } from '@inventory-platform/contracts';
import { DomainError } from './errors.js';
import { isInbound, type PostingLeg } from './posting.js';

/** P2-07: trạng thái một location (đọc dưới FOR SHARE trong posting). */
export interface LocationState {
  id: string;
  warehouseId: string;
  code: string;
  status: MasterStatus;
  isPickable: boolean;
  /** Có location con chưa ARCHIVED ⇒ không phải lá. */
  hasChildren: boolean;
}

export interface LocationRuleInput {
  documentType: DocumentType;
  legs: readonly PostingLeg[];
  locations: ReadonlyMap<string, LocationState>;
  /** warehouseId → warehouses.location_required. */
  locationRequired: ReadonlyMap<string, boolean>;
  /** Chân xuất phải từ location is_pickable (xuất bán, tiêu hao sản xuất, giữ hàng). */
  requirePickable: boolean;
}

/** Loại chứng từ mà chân xuất phải lấy từ location is_pickable. Reservation (giữ hàng) kiểm riêng qua requirePickable. */
export function pickRequired(documentType: DocumentType): boolean {
  return documentType === 'ISSUE' || documentType === 'PRODUCTION_CONSUMPTION';
}

/**
 * Luật location cho các chân ghi sổ (DATABASE_DESIGN §3.2):
 * - kho location_required → mọi chân phải có location (LOCATION_REQUIRED);
 * - location phải thuộc đúng kho của chân (NOT_FOUND), FK 3 cột là lưới an toàn cuối;
 * - ARCHIVED: không dùng được; INACTIVE: không nhận hàng, vẫn xuất/chuyển đi được (LOCATION_NOT_ACTIVE);
 * - chỉ nhập vào location lá (LOCATION_NOT_LEAF);
 * - chân xuất bán/giữ hàng chỉ từ location is_pickable (LOCATION_NOT_PICKABLE).
 */
export function assertLegLocations(input: LocationRuleInput): void {
  for (const leg of input.legs) {
    const { warehouseId, locationId } = leg.key;
    const base = { lineNo: leg.lineNo, warehouseId, locationId };
    if (!locationId) {
      if (input.locationRequired.get(warehouseId)) throw new DomainError('LOCATION_REQUIRED', 'Kho yêu cầu chỉ định location cho mọi dòng', base);
      continue;
    }
    const loc = input.locations.get(locationId);
    if (!loc || loc.warehouseId !== warehouseId) throw new DomainError('NOT_FOUND', 'Không tìm thấy location trong kho', base);
    const inbound = isInbound(leg.movementType);
    if (loc.status === 'ARCHIVED' || (inbound && loc.status !== 'ACTIVE')) {
      throw new DomainError('LOCATION_NOT_ACTIVE', 'Location ' + loc.code + ' đang ở trạng thái ' + loc.status, { ...base, status: loc.status });
    }
    if (inbound && loc.hasChildren) throw new DomainError('LOCATION_NOT_LEAF', 'Chỉ đặt hàng vào location lá (location ' + loc.code + ' có location con)', base);
    if (!inbound && input.requirePickable && !loc.isPickable) {
      throw new DomainError('LOCATION_NOT_PICKABLE', 'Location ' + loc.code + ' không cho phép lấy hàng (isPickable=false)', base);
    }
  }
}

/** Materialized path 'A/01/03' (mã location không chứa '/'). */
export function locationPath(parentPath: string | null | undefined, code: string): string {
  const path = parentPath ? parentPath + '/' + code : code;
  if (path.length > 512) throw new DomainError('VALIDATION_FAILED', 'Đường dẫn location quá dài (tối đa 512 ký tự)', { path });
  return path;
}
