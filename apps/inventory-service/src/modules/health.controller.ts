import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { Public } from '../infrastructure/auth/decorators.js';
import { listMigrations } from '../migrate.js';
import { DB } from '../shared/tokens.js';

@Controller('health')
export class HealthController {
  private expected: Promise<string[]> | null = null;

  constructor(@Inject(DB) private readonly db: Db) {}

  @Public()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Sẵn sàng khi DB trả lời và mọi migration trên đĩa đã được áp. */
  @Public()
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    try {
      this.expected ??= listMigrations().then((m) => m.map((x) => x.version));
      const expected = await this.expected;
      const rows = (await sql<{ version: string }>`SELECT version FROM schema_migrations`.execute(this.db)).rows;
      const applied = new Set(rows.map((r) => r.version));
      const pending = expected.filter((v) => !applied.has(v));
      if (pending.length) {
        res.status(503);
        return { status: 'not_ready', reason: 'pending_migrations', pending };
      }
      return { status: 'ready', schemaVersion: expected[expected.length - 1] ?? null };
    } catch {
      res.status(503);
      return { status: 'not_ready', reason: 'database_unavailable' };
    }
  }
}
