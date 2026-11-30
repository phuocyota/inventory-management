/** Quantity = chuỗi thập phân (API_CONTRACTS: tối đa 6 chữ số thập phân). */
export type Quantity = string;

const DECIMAL = /^-?\d+(\.\d{1,6})?$/;
export const MAX_QUANTITY_SCALE = 6;

/** qty(1.5) → "1.5". Từ chối NaN/Infinity, hơn 6 chữ số thập phân, số dạng mũ (dùng chuỗi cho số rất lớn/nhỏ). */
export function qty(value: number | string): Quantity {
  if (typeof value === 'string') {
    const s = value.trim();
    if (!DECIMAL.test(s)) throw new RangeError('Số lượng không hợp lệ (cần chuỗi thập phân, tối đa 6 chữ số thập phân): ' + JSON.stringify(value));
    return s;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new RangeError('Số lượng phải là số hữu hạn');
  const s = String(value);
  if (/e/i.test(s)) throw new RangeError('Số lượng ' + s + ' ở dạng mũ: hãy truyền chuỗi thập phân');
  if (!DECIMAL.test(s)) throw new RangeError('Số lượng ' + s + ' có hơn ' + MAX_QUANTITY_SCALE + ' chữ số thập phân');
  return s === '-0' ? '0' : s;
}
