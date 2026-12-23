import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { Queues } from './lib/queues.js';
import { z } from 'zod';
import type { Config } from './config.js';
import { loggerOptions } from './logger.js';
import { errors } from './lib/errors.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { healthRoutes } from './modules/health/routes.js';
import { createKysely } from './lib/db.js';
import { authRoutes } from './modules/auth/routes.js';

export type AppDeps = {
  pool: pg.Pool;
  redis: Redis;
  queues: Queues;
};

const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

const HelloQuery = z.object({
  name: z.string().min(2).max(30),
});

export function buildApp(config: Config, deps: AppDeps) {
  const app = Fastify({
    logger: loggerOptions(config),
    logController: new LogController({
      requestIdLogLabel: 'requestId',
      disableRequestLogging: (req) => req.url.startsWith('/health'),
    }),
    genReqId: (req) => {
      const incoming = req.headers[REQUEST_ID_HEADER];
      if (typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming)) {
        return incoming;
      }
      return randomUUID();
    },
  });

  deps.redis.on('error', (err) => {
    app.log.warn({ err }, 'redis connection error');
  });
  deps.pool.on('error', (err) => {
    app.log.error({ err }, 'idle postgres client error');
  });

  deps.queues.notifications.on('error', (err) => {
    app.log.warn({ err }, 'queue redis connection error');
  });

  app.addHook('onRequest', (request, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    done();
  });

  app.addHook('onClose', async () => {
    await Promise.allSettled([
      deps.queues.notifications.close(),
      deps.pool.end(),
      deps.redis.quit(),
    ]);
  });

  const db = createKysely(deps.pool);

  registerErrorHandler(app);
  healthRoutes(app, deps);
  authRoutes(app, { db, queues: deps.queues, webUrl: config.WEB_URL, log: app.log });

  app.get('/v1/hello', (request) => {
    const { name } = HelloQuery.parse(request.query);
    if (name === 'admin') {
      throw errors.forbidden('Admins cannot be greeted');
    }
    return { message: `Hello, ${name}`, requestId: request.id };
  });

  return app;
}
