import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

export interface Migration {
  version: string;
  sql: string;
  checksum: string;
}

/** Tìm thư mục migrations: MIGRATIONS_DIR hoặc đi ngược lên từ file đang chạy. */
export function findMigrationsDir(): string {
  if (process.env.MIGRATIONS_DIR) return path.resolve(process.env.MIGRATIONS_DIR);
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'migrations');
    if (existsSync(path.join(candidate, '0001_base.sql'))) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error('Không tìm thấy thư mục migrations (đặt MIGRATIONS_DIR)');
}

export async function listMigrations(dir = findMigrationsDir()): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  return Promise.all(
    files.map(async (f) => {
      const text = await readFile(path.join(dir, f), 'utf8');
      return { version: f.replace(/\.sql$/, ''), sql: text, checksum: createHash('sha256').update(text).digest('hex') };
    }),
  );
}

/**
 * Áp migrations theo thứ tự, mỗi file một transaction.
 * - Advisory lock phiên: nhiều migrator chạy song song vẫn an toàn (người sau chờ rồi thấy đã áp xong).
 * - Checksum: file đã áp mà bị sửa → dừng (migration phải append-only).
 */
export async function runMigrations(
  databaseUrl: string,
  opts: { dir?: string; log?: (msg: string) => void } = {},
): Promise<{ applied: string[]; total: number }> {
  const migrations = await listMigrations(opts.dir);
  const log = opts.log ?? (() => undefined);
  const client = new pg.Client({ connectionString: databaseUrl, application_name: 'inventory-migrate' });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', ['inventory-platform:migrations']);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version varchar(128) PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const rows = (await client.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations')).rows;
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    const done: string[] = [];
    for (const m of migrations) {
      const prev = applied.get(m.version);
      if (prev) {
        if (prev !== m.checksum) throw new Error('Migration ' + m.version + ' đã bị sửa sau khi áp dụng (checksum khác)');
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [m.version, m.checksum]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error('Migration ' + m.version + ' thất bại: ' + (e as Error).message);
      }
      log('applied ' + m.version);
      done.push(m.version);
    }
    return { applied: done, total: migrations.length };
  } finally {
    await client.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await client.end();
  }
}

async function main(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error('Thiếu DATABASE_URL');
  const r = await runMigrations(url, { log: (m) => console.log('[migrate] ' + m) });
  console.log('[migrate] xong: áp ' + r.applied.length + ' / tổng ' + r.total + ' migration');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('[migrate] ' + (e as Error).message);
    process.exit(1);
  });
}
