import { loadConfig } from './config.js';
import { buildApp } from './app.js';
import { createDbPool } from './lib/db.js';
import { createRedis } from './lib/redis.js';

const config = loadConfig();
const db = createDbPool(config);
const redis = createRedis(config);
const app = buildApp(config, { db, redis });

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  app.log.fatal({ err }, 'failed to start');
  process.exit(1);
}
