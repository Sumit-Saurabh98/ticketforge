import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Queues } from '../src/lib/queues.js';
import { buildTestApp } from './helpers.js';

describe('email verification', () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let queues: Queues;

  beforeAll(() => {
    ({ app, pool, queues } = buildTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE users CASCADE');
    await queues.notifications.drain(); // remove jobs left by earlier tests
  });

  // Signs up, then reads the token out of the queued email, like a user clicking the link.
  async function signupAndGetToken(email = 'verify@example.com'): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/signup',
      payload: { email, password: 'correct-horse-42', name: 'Verify Me' },
    });
    expect(res.statusCode).toBe(201);

    const [job] = await queues.notifications.getJobs(['waiting']);
    const token = job?.data.text.match(/token=([\w-]+)/)?.[1];
    if (!token) throw new Error('no verification token found in the queued email');
    return token;
  }

  function verify(token: string) {
    return app.inject({ method: 'POST', url: '/v1/auth/verify-email', payload: { token } });
  }

  async function isVerified(email: string): Promise<boolean> {
    const { rows } = await pool.query<{ verified: boolean }>(
      'SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE email = $1',
      [email],
    );
    return rows[0]?.verified ?? false;
  }

  it('queues exactly one email.send job to the new user', async () => {
    await signupAndGetToken();

    const jobs = await queues.notifications.getJobs(['waiting']);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.name).toBe('email.send');
    expect(jobs[0]?.data.to).toBe('verify@example.com');
    expect(jobs[0]?.opts.attempts).toBe(5);
  });

  it('stores only the hash of the token', async () => {
    const token = await signupAndGetToken();

    const { rows } = await pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM email_tokens',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).not.toBe(token);
    expect(rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('verifies the email with a valid token', async () => {
    const token = await signupAndGetToken();

    const res = await verify(token);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ verified: true });
    expect(await isVerified('verify@example.com')).toBe(true);
  });

  it('rejects a token that was already used', async () => {
    const token = await signupAndGetToken();
    await verify(token);

    const res = await verify(token);

    expect(res.statusCode).toBe(400);
  });

  it('rejects an expired token', async () => {
    const token = await signupAndGetToken();
    await pool.query("UPDATE email_tokens SET expires_at = now() - interval '1 minute'");

    const res = await verify(token);

    expect(res.statusCode).toBe(400);
    expect(await isVerified('verify@example.com')).toBe(false);
  });

  it('rejects an unknown token', async () => {
    const res = await verify('this-token-does-not-exist');

    expect(res.statusCode).toBe(400);
  });
});
