import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from '@tf/db';
import type { Config } from '../config.js';

export type Db = Kysely<Database>;

export function createDbPool(config: Config): pg.Pool {
  return new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    query_timeout: 5_000,
  });
}

export function createKysely(pool: pg.Pool): Db {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
