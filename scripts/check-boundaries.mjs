#!/usr/bin/env node
// Quy tắc phụ thuộc (SYSTEM_ARCHITECTURE §2): contracts/core không import framework/hạ tầng.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const RULES = [
  { dir: 'packages/inventory-contracts/src', forbidden: [/^@nestjs\//, /^kysely/, /^pg$/, /^express/, /^@inventory-platform\/core/, /^node:/] },
  { dir: 'packages/inventory-core/src', forbidden: [/^@nestjs\//, /^kysely/, /^pg$/, /^express/, /^jose/, /^argon2/, /^pino/, /^node:/] },
  // SDK chạy ở server của app client: chỉ phụ thuộc contracts (+ node:), không kéo framework/hạ tầng/logic tồn kho
  { dir: 'packages/inventory-server-sdk/src', forbidden: [/^@nestjs\//, /^kysely/, /^pg$/, /^express/, /^jose/, /^argon2/, /^pino/, /^zod/, /^@inventory-platform\/core/, /^@inventory-platform\/service/] },
];

async function* files(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

let failed = 0;
for (const rule of RULES) {
  for await (const f of files(rule.dir)) {
    const text = await readFile(f, 'utf8');
    for (const m of text.matchAll(/(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1] ?? m[2];
      if (rule.forbidden.some((re) => re.test(spec))) {
        console.error(f + ': không được import "' + spec + '"');
        failed++;
      }
    }
  }
}
if (failed) process.exit(1);
console.log('boundaries ok');
