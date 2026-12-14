import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import { FileMigrationProvider, Migrator } from 'kysely/migration';
import pg from 'pg';
import { z } from 'zod';

const Env = z.object({
  DATABASE_DIRECT_URL: z.url(),
});

const env = Env.safeParse(process.env);
if (!env.success) {
  process.stderr.write(`Invalid configuration:\n${z.prettifyError(env.error)}\n`);
  process.exit(1);
}

const command = process.argv[2] ?? 'latest';

if (command !== 'latest' && command !== 'down') {
  process.stderr.write(`Unknown command "${command}". Use "latest" or "down".\n`);
  process.exit(1);
}

const db = new Kysely<unknown>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: env.data.DATABASE_DIRECT_URL, max: 1 }),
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

const { error, results } =
  command === 'latest' ? await migrator.migrateToLatest() : await migrator.migrateDown();

for (const r of results || []) {
  const icon = r.status === 'Success' ? '✔' : r.status === 'Error' ? '✖' : '–';
  process.stdout.write(`${icon} ${r.direction} ${r.migrationName} (${r.status})\n`);
}

if (results?.length === 0) {
  process.stdout.write('Nothing to do: database is up to date.\n');
}

await db.destroy();

if (error) {
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  process.stderr.write(`Migration failed: ${message}\n`);
  process.exit(1);
}
