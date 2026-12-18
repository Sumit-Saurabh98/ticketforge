import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildTestApp } from './helpers.js';

type ErrorResponse = {
  error: {
    code: string;
    message: string;
    details?: { fields?: Record<string, string[]> };
    requestId: string;
  };
};

describe('error format', () => {
  let app: FastifyInstance;

  beforeAll(() => {
    app = buildTestApp().app;
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 200 and echoes a valid x-request-id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/hello?name=Sumit',
      headers: { 'x-request-id': 'test-req-12345' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBe('test-req-12345');
    expect(res.json()).toEqual({ message: 'Hello, Sumit', requestId: 'test-req-12345' });
  });

  it('returns 400 VALIDATION_ERROR with field details', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/hello?name=a' });

    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorResponse>();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.fields?.name).toBeDefined();
    expect(body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('returns 403 FORBIDDEN from an AppError', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/hello?name=admin' });

    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorResponse>().error.code).toBe('FORBIDDEN');
  });

  it('returns 404 NOT_FOUND for unknown routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/nope' });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorResponse>().error).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Route GET /v1/nope not found',
    });
  });
});
