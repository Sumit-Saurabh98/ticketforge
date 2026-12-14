import { Redis } from 'ioredis';
import type { Config } from '../config.js';

export function createRedis(config: Config): Redis {
  return new Redis(config.REDIS_URL, {
    connectTimeout: 5_000,
    commandTimeout: 1_000,
    maxRetriesPerRequest: 1,
  });
}
