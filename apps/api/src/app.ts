import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Config } from './config.js';
import { loggerOptions } from './logger.js';
import { errors } from './lib/errors.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { healthRoutes } from './modules/health/routes.js';

export type AppDeps = {
  db: pg.Pool;
  redis: Redis;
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
  deps.db.on('error', (err) => {
    app.log.error({ err }, 'idle postgres client error');
  });

  app.addHook('onRequest', (request, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    done();
  });

  app.addHook('onClose', async () => {
    await Promise.allSettled([deps.db.end(), deps.redis.quit()]);
  });

  registerErrorHandler(app);
  healthRoutes(app, deps);

  app.get('/v1/hello', (request) => {
    const { name } = HelloQuery.parse(request.query);
    if (name === 'admin') {
      throw errors.forbidden('Admins cannot be greeted');
    }
    return { message: `Hello, ${name}`, requestId: request.id };
  });

  return app;
}
