import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

describe('users table (real postgres)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: inject('databaseUrl') });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE users CASCADE');
  });

  async function insertUser(email: string) {
    await pool.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [
      randomUUID(),
      email,
      'Test User',
    ]);
  }

  it('rejects the same email with different casing (citext unique)', async () => {
    await insertUser('Sumit@Example.com');

    await expect(insertUser('sumit@example.com')).rejects.toMatchObject({ code: '23505' });
  });

  it('bumps updated_at on update (trigger)', async () => {
    await insertUser('trigger@example.com');

    const { rows } = await pool.query<{ bumped: boolean }>(
      `UPDATE users SET name = 'Changed' WHERE email = 'trigger@example.com'
       RETURNING updated_at > created_at AS bumped`,
    );

    expect(rows[0]?.bumped).toBe(true);
  });
});
