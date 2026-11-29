import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { findMigrationsDir, listMigrations, runMigrations } from '../src/migrate.js';
import { startDatabase, type TestDatabase } from './support/harness.js';

describe('migrations (P1-01)', () => {
  let db: TestDatabase;
  before(async () => {
    db = await startDatabase();
  });
  after(async () => db?.stop());

  it('hai migrator chạy song song trên DB trống: không lỗi, áp đúng một lần', async () => {
    const total = (await listMigrations()).length;
    const [a, b] = await Promise.all([runMigrations(db.url), runMigrations(db.url)]);
    assert.equal(a.applied.length + b.applied.length, total);
    const c = new pg.Client({ connectionString: db.url });
    await c.connect();
    const rows = (await c.query('SELECT count(*)::int AS n FROM schema_migrations')).rows;
    assert.equal(rows[0].n, total);
    await c.end();
  });

  it('chạy lại là no-op (idempotent)', async () => {
    const r = await runMigrations(db.url);
    assert.deepEqual(r.applied, []);
  });

  it('migration đã áp bị sửa → dừng với lỗi checksum', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'inv-mig-'));
    await cp(findMigrationsDir(), dir, { recursive: true });
    const f = path.join(dir, '0001_base.sql');
    await writeFile(f, (await readFile(f, 'utf8')) + '\n-- sửa lén\n');
    await assert.rejects(runMigrations(db.url, { dir }), /checksum/);
  });

  it('stock_movements không TRUNCATE được (statement trigger)', async () => {
    const c = new pg.Client({ connectionString: db.url });
    await c.connect();
    // CASCADE: không để FK (serial → movement) chặn trước — kiểm chính trigger
    await assert.rejects(c.query('TRUNCATE stock_movements CASCADE'), /append-only/);
    await assert.rejects(c.query('TRUNCATE stock_movement_serials'), /append-only/);
    await c.end();
  });
});
