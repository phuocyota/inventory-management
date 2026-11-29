import pg from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import type { DB } from './types.js';

// numeric(1700), int8(20), date(1082) giữ dạng chuỗi: không mất chính xác, không lệch múi giờ.
pg.types.setTypeParser(1700, (v) => v);
pg.types.setTypeParser(20, (v) => v);
pg.types.setTypeParser(1082, (v) => v);

/** Kysely<DB> dùng cho cả kết nối gốc lẫn transaction (Transaction<DB> kế thừa Kysely<DB>). */
export type Db = Kysely<DB>;

/**
 * onError: lỗi trên kết nối idle (Postgres restart, failover…). Không có listener thì pg ném uncaught và làm sập process;
 * pool tự bỏ kết nối hỏng và mở kết nối mới ở request sau.
 */
export function createDatabase(url: string, max = 20, onError: (err: Error) => void = () => undefined): Db {
  const pool = new pg.Pool({ connectionString: url, max, application_name: 'inventory-service' });
  pool.on('error', onError);
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
