import { sql } from 'kysely';
import type { EmailTokenPurpose, NewUser, User } from '@tf/db';
import type { Db } from '../../lib/db.js';

// Returns undefined when the email is already taken (no exception, no race).
export async function insertUser(db: Db, user: NewUser): Promise<User | undefined> {
  return db
    .insertInto('users')
    .values(user)
    .onConflict((oc) => oc.column('email').doNothing())
    .returningAll()
    .executeTakeFirst();
}

export async function insertEmailToken(
  db: Db,
  userId: string,
  purpose: EmailTokenPurpose,
  tokenHash: string,
  ttlHours: number,
): Promise<string> {
  const row = await db
    .insertInto('email_tokens')
    .values({
      user_id: userId,
      purpose,
      token_hash: tokenHash,
      expires_at: sql<Date>`now() + make_interval(hours => ${ttlHours})`,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

// Marks the token used and returns its user, in ONE statement: a token can be consumed only once,
// even if two requests arrive at the same time.
export async function consumeEmailToken(
  db: Db,
  tokenHash: string,
  purpose: EmailTokenPurpose,
): Promise<string | undefined> {
  const row = await db
    .updateTable('email_tokens')
    .set({ used_at: sql<Date>`now()` })
    .where('token_hash', '=', tokenHash)
    .where('purpose', '=', purpose)
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .returning('user_id')
    .executeTakeFirst();
  return row?.user_id;
}

export async function markEmailVerified(db: Db, userId: string): Promise<void> {
  await db
    .updateTable('users')
    .set({ email_verified_at: sql<Date>`now()` })
    .where('id', '=', userId)
    .where('email_verified_at', 'is', null)
    .execute();
}
