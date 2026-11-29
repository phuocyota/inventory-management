import type { UnitDimension } from '@inventory-platform/contracts';
import { assertScale, qty, type Qty } from './decimal.js';
import { DomainError } from './errors.js';

export interface UnitInfo {
  id: string;
  code: string;
  dimension: UnitDimension;
  factorToDimensionBase: string;
  allowsFraction: boolean;
}

export interface ItemUnitConversion {
  unitId: string;
  factorToBase: string;
}

/**
 * Hệ số đổi 1 đơn vị nhập về đơn vị cơ sở của item.
 * Thứ tự: cùng đơn vị → quy đổi riêng của item → cùng dimension (trừ PACKAGING/OTHER) → lỗi.
 */
export function resolveConversionFactor(input: UnitInfo, base: UnitInfo, conversions: ItemUnitConversion[]): Qty {
  if (input.id === base.id) return qty(1);
  const specific = conversions.find((c) => c.unitId === input.id);
  if (specific) return qty(specific.factorToBase);
  const implicit = input.dimension === base.dimension && input.dimension !== 'PACKAGING' && input.dimension !== 'OTHER';
  if (implicit) return qty(input.factorToDimensionBase).div(qty(base.factorToDimensionBase));
  throw new DomainError('UNIT_CONVERSION_NOT_FOUND', `Không có quy đổi từ ${input.code} sang ${base.code}`, {
    fromUnit: input.code,
    toUnit: base.code,
  });
}

/** Đổi số lượng nhập về đơn vị cơ sở; không làm tròn — vượt 6 số lẻ hoặc phân số ở đơn vị nguyên là lỗi. */
export function toBaseQuantity(quantity: string, factor: Qty, base: UnitInfo): Qty {
  const result = qty(quantity).mul(factor);
  assertScale(result);
  if (!base.allowsFraction && !result.isInteger()) {
    throw new DomainError('FRACTIONAL_QUANTITY_NOT_ALLOWED', `Đơn vị ${base.code} chỉ nhận số nguyên`, {
      unit: base.code,
      quantity: result.toFixed(),
    });
  }
  if (result.lte(0)) throw new DomainError('VALIDATION_FAILED', 'quantity phải > 0');
  return result;
}
