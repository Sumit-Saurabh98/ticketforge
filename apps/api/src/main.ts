import { loadConfig } from './config.js';
import { buildApp } from './app.js';
import { createDbPool } from './lib/db.js';
import { createRedis } from './lib/redis.js';
import { createQueues } from './lib/queues.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const config = loadConfig();
const pool = createDbPool(config);
const redis = createRedis(config);
const queues = createQueues(config);
const app = buildApp(config, { pool, redis, queues });

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;

  shuttingDown = true;

  app.log.info({ signal }, 'shutdown started');

  const forceExit = setTimeout(() => {
    app.log.error({ signal }, 'shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    await app.close();
    app.log.info('shutdown complete');
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'error during shutdown');
    process.exit(1);
  }
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  app.log.fatal({ err }, 'failed to start');
  process.exit(1);
}
