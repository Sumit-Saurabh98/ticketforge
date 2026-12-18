import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp } from './helpers.js';

describe('health check', () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('GET /health/live returns 200', async () => {
    const { app } = buildTestApp();
    close = () => app.close();

    const res = await app.inject({ method: 'GET', url: '/health/live' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('GET /health/ready returns 200 when postgres and redis are up', async () => {
    const { app } = buildTestApp();
    close = () => app.close();

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'ready',
      checks: { postgres: { status: 'up' }, redis: { status: 'up' } },
    });
  });

  it('GET /health/ready returns 503 when redis is unreachable', async () => {
    const { app } = buildTestApp({ REDIS_URL: 'redis://127.0.0.1:1' });
    close = () => app.close();

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: 'not_ready',
      checks: { postgres: { status: 'up' }, redis: { status: 'down' } },
    });
  });
});
