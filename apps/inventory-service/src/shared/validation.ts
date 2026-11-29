import type { z } from 'zod';
import { DomainError } from '@inventory-platform/core';

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new DomainError('VALIDATION_FAILED', 'Dữ liệu không hợp lệ', {
      issues: r.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code, message: i.message })),
    });
  }
  return r.data;
}
