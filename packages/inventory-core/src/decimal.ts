import { Decimal } from 'decimal.js';
import { DomainError } from './errors.js';

export const QuantityDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP, toExpNeg: -30, toExpPos: 40 });
export type Qty = InstanceType<typeof QuantityDecimal>;

/** Số chữ số thập phân tối đa lưu trong DB: numeric(20,6). */
export const QUANTITY_SCALE = 6;

export function qty(value: string | number | Qty): Qty {
  return new QuantityDecimal(value as Decimal.Value);
}

export const ZERO = qty(0);

/** Chuỗi chuẩn hóa không dùng ký hiệu mũ, bỏ số 0 thừa. */
export function fmt(value: Qty): string {
  return value.toFixed();
}

/** Bảo đảm số lượng không vượt quá 6 chữ số thập phân (không làm tròn lặng lẽ). */
export function assertScale(value: Qty, field = 'quantity'): Qty {
  if (value.decimalPlaces() > QUANTITY_SCALE) {
    throw new DomainError('QUANTITY_PRECISION_EXCEEDED', `${field} vượt quá ${QUANTITY_SCALE} chữ số thập phân`, {
      field,
      value: fmt(value),
    });
  }
  return value;
}
