import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import type { Config } from './config.js';
import { loggerOptions } from './logger.js';

const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

export function buildApp(config: Config) {
  const app = Fastify({
    logger: loggerOptions(config),
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    genReqId: (req) => {
      const incoming = req.headers[REQUEST_ID_HEADER];
      if (typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming)) {
        return incoming;
      }
      return randomUUID();
    },
  });

  app.addHook('onRequest', (request, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    done();
  });

  app.get('/v1/hello', (request) => {
    request.log.info({ greeting: 'hi' }, 'handling hello');
    return { message: 'Hello from TicketForge', requestId: request.id };
  });

  return app;
}
