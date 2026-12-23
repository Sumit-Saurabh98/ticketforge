import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp } from './helpers.js';

type SignupResponse = {
  user: { id: string; email: string; name: string; emailVerified: boolean; createdAt: string };
};
type ErrorResponse = {
  error: { code: string; details?: { fields?: Record<string, string[]> } };
};

const validBody = { email: 'Sumit@Example.com', password: 'correct-horse-42', name: 'Sumit' };

describe('POST /v1/auth/signup', () => {
  let app: FastifyInstance;
  let pool: pg.Pool;

  beforeAll(() => {
    ({ app, pool } = buildTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE users CASCADE');
  });

  function signup(body: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/v1/auth/signup', payload: body });
  }

  it('creates a user, normalises the email and never returns the hash', async () => {
    const res = await signup(validBody);

    expect(res.statusCode).toBe(201);
    const { user } = res.json<SignupResponse>();
    expect(user).toMatchObject({ email: 'sumit@example.com', name: 'Sumit', emailVerified: false });
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).not.toContain('password');
  });

  it('stores an argon2id hash, not the password', async () => {
    await signup(validBody);

    const { rows } = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE email = $1',
      ['sumit@example.com'],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(rows[0]?.password_hash).not.toContain(validBody.password);
  });

  it('returns 409 CONFLICT when the email is taken (any casing)', async () => {
    await signup(validBody);

    const res = await signup({ ...validBody, email: 'SUMIT@example.COM' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorResponse>().error.code).toBe('CONFLICT');
  });

  it.each([
    ['short password', { password: 'short' }, 'password'],
    ['common password', { password: 'Password' }, 'password'],
    ['password over 256 characters', { password: 'x'.repeat(257) }, 'password'],
    ['invalid email', { email: 'not-an-email' }, 'email'],
    ['empty name', { name: '   ' }, 'name'],
  ])('returns 400 for %s', async (_case, override, field) => {
    const res = await signup({ ...validBody, ...override });

    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorResponse>();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.fields?.[field]).toBeDefined();
  });

  describe('POST /v1/auth/signup when the queue is down', () => {
    it('still creates the user (the email can be re-sent later)', async () => {
      const { app } = buildTestApp({ REDIS_QUEUE_URL: 'redis://127.0.0.1:1' });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'queue-down@example.com', password: 'correct-horse-42', name: 'Q' },
      });

      expect(res.statusCode).toBe(201);
      await app.close();
    });
  });
});
