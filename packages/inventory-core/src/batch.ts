import { DomainError } from './errors.js';

/** Ngày lô dạng YYYY-MM-DD (BR-05). So sánh chuỗi = so sánh ngày. */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(v: string): boolean {
  const m = ISO_DATE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

export function addDays(isoDate: string, days: number): string {
  if (!isIsoDate(isoDate)) throw new DomainError('VALIDATION_FAILED', 'Ngày không hợp lệ: ' + isoDate);
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Ngày lịch tại múi giờ của tenant (hết hạn tính theo ngày địa phương). */
export function localDate(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return get('year') + '-' + get('month') + '-' + get('day');
}

/** "Hết hạn" là thuộc tính suy ra: expires_on < hôm nay (ngày hết hạn vẫn còn dùng được). */
export function isExpired(expiresOn: string | null | undefined, today: string): boolean {
  return Boolean(expiresOn) && expiresOn! < today;
}

export interface BatchDatesInput {
  manufacturedOn?: string | null;
  expiresOn?: string | null;
}

export interface BatchPolicy {
  requireExpiryDate: boolean;
  defaultShelfLifeDays: number | null;
}

/**
 * BR-04/05/15: kiểm tra ngày lô khi TẠO lô mới.
 * Không có expiresOn mà item có defaultShelfLifeDays → expiresOn = (manufacturedOn ?? ngày nhận) + số ngày.
 */
export function resolveNewBatchDates(input: BatchDatesInput, policy: BatchPolicy, receivedOn: string): { manufacturedOn: string | null; expiresOn: string | null } {
  const manufacturedOn = input.manufacturedOn ?? null;
  let expiresOn = input.expiresOn ?? null;
  for (const [field, v] of [['manufacturedOn', manufacturedOn], ['expiresOn', expiresOn]] as const) {
    if (v !== null && !isIsoDate(v)) throw new DomainError('VALIDATION_FAILED', field + ' phải là ngày YYYY-MM-DD', { field });
  }
  if (!expiresOn && policy.defaultShelfLifeDays) expiresOn = addDays(manufacturedOn ?? receivedOn, policy.defaultShelfLifeDays);
  if (!expiresOn && policy.requireExpiryDate) throw new DomainError('EXPIRY_DATE_REQUIRED', 'Item bắt buộc hạn dùng cho lô');
  if (manufacturedOn && expiresOn && manufacturedOn > expiresOn) {
    throw new DomainError('VALIDATION_FAILED', 'manufacturedOn phải ≤ expiresOn', { manufacturedOn, expiresOn });
  }
  return { manufacturedOn, expiresOn };
}

/** BR-06: metadata lô bất biến — trường client gửi phải khớp lô đã có. */
export function assertBatchMetadataMatches(existing: { batchNumber: string; manufacturedOn: string | null; expiresOn: string | null }, input: BatchDatesInput): void {
  const conflicts: Record<string, { existing: string | null; requested: string | null }> = {};
  if (input.manufacturedOn !== undefined && input.manufacturedOn !== existing.manufacturedOn) {
    conflicts.manufacturedOn = { existing: existing.manufacturedOn, requested: input.manufacturedOn ?? null };
  }
  if (input.expiresOn !== undefined && input.expiresOn !== existing.expiresOn) {
    conflicts.expiresOn = { existing: existing.expiresOn, requested: input.expiresOn ?? null };
  }
  if (Object.keys(conflicts).length) {
    throw new DomainError('BATCH_METADATA_CONFLICT', 'Lô ' + existing.batchNumber + ' đã tồn tại với thông tin khác', { batchNumber: existing.batchNumber, conflicts });
  }
}
