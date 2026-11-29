import { fmt, qty } from '@inventory-platform/core';

/** numeric từ DB ('96.000000') → chuỗi chuẩn ('96'). */
export function n(v: string | number): string {
  return fmt(qty(v));
}
export function nn(v: string | number | null | undefined): string | null {
  return v === null || v === undefined ? null : n(v);
}
