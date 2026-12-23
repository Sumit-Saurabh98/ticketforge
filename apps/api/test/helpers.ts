import { inject } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDbPool } from '../src/lib/db.js';
import { createRedis } from '../src/lib/redis.js';
import { createQueues } from '../src/lib/queues.js';

export function testConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    REDIS_QUEUE_URL: inject('redisUrl'),
    ...overrides,
  });
}

export function buildTestApp(overrides: Record<string, string> = {}) {
  const config = testConfig(overrides);
  const pool = createDbPool(config);
  const redis = createRedis(config);
  const queues = createQueues(config);
  const app = buildApp(config, { pool, redis, queues });
  return { app, pool, redis, queues };
}
