import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import { FileMigrationProvider, Migrator, type MigrationResultSet } from 'kysely/migration';
import pg from 'pg';

export type MigrationCommand = 'latest' | 'down';

export async function runMigrations(
  connectionString: string,
  command: MigrationCommand,
): Promise<MigrationResultSet> {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString, max: 1 }),
    }),
  });

  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(import.meta.dirname, 'migrations'),
    }),
  });

  try {
    return command === 'latest' ? await migrator.migrateToLatest() : await migrator.migrateDown();
  } finally {
    await db.destroy();
  }
}
