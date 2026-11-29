/** JSON có thứ tự khóa ổn định — dùng để fingerprint request idempotency (port từ mbh request-fingerprint). */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((v) => stableJson(v === undefined ? null : v)).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + stableJson(obj[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
