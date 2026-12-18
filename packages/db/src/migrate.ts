import { z } from 'zod';
import { runMigrations } from './migrator.js';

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

const { error, results } = await runMigrations(env.data.DATABASE_DIRECT_URL, command);

for (const r of results ?? []) {
  const icon = r.status === 'Success' ? '✔' : r.status === 'Error' ? '✖' : '–';
  process.stdout.write(`${icon} ${r.direction} ${r.migrationName} (${r.status})\n`);
}

if (results?.length === 0) {
  process.stdout.write('Nothing to do: database is up to date.\n');
}

if (error) {
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  process.stderr.write(`Migration failed: ${message}\n`);
  process.exit(1);
}
