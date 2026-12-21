import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../../app.js';

type CheckResult = { status: 'up' | 'down'; latencyMs: number; error?: string };

async function runCheck(fn: () => Promise<unknown>): Promise<CheckResult> {
  const started = performance.now();
  try {
    await fn();
    return { status: 'up', latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : 'unknown error',
    };
  }
}

export function healthRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get('/health/live', () => ({ status: 'ok' }));

  app.get('/health/ready', async (_request, reply) => {
    const [postgres, redis] = await Promise.all([
      runCheck(() => deps.pool.query('SELECT 1')),
      runCheck(() => deps.redis.ping()),
    ]);
    const ready = postgres.status === 'up' && redis.status === 'up';
    return reply.code(ready ? 200 : 503).send({
      status: ready ? 'ready' : 'not_ready',
      checks: { postgres, redis },
    });
  });
}
