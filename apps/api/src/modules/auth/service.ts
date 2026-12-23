import type { FastifyBaseLogger } from 'fastify';
import { JOB_NAMES } from '@tf/shared';
import type { User } from '@tf/db';
import type { Db } from '../../lib/db.js';
import { errors } from '../../lib/errors.js';
import type { Queues } from '../../lib/queues.js';
import { withTimeout } from '../../lib/timeout.js';
import { generateToken, hashToken } from '../../lib/tokens.js';
import { verificationEmail } from './emails.js';
import { hashPassword } from './password.js';
import { consumeEmailToken, insertEmailToken, insertUser, markEmailVerified } from './repo.js';
import type { SignupInput } from './schemas.js';

const VERIFY_EMAIL_TTL_HOURS = 24;
const ENQUEUE_TIMEOUT_MS = 2_000;

export type AuthDeps = {
  db: Db;
  queues: Queues;
  webUrl: string;
  log: FastifyBaseLogger;
};

export async function signup(deps: AuthDeps, input: SignupInput): Promise<User> {
  const passwordHash = await hashPassword(input.password);
  const { token, hash } = generateToken();

  // User and token are saved together, or not at all.
  const { user, tokenId } = await deps.db.transaction().execute(async (trx) => {
    const user = await insertUser(trx, {
      email: input.email,
      name: input.name,
      password_hash: passwordHash,
    });
    if (!user) {
      throw errors.conflict('An account with this email already exists');
    }
    const tokenId = await insertEmailToken(
      trx,
      user.id,
      'VERIFY_EMAIL',
      hash,
      VERIFY_EMAIL_TTL_HOURS,
    );
    return { user, tokenId };
  });

  // After COMMIT: queue the email. If Redis is down, the signup still succeeds
  // (the user can ask for a new link later), so we log instead of failing the request.
  const link = `${deps.webUrl}/verify-email?token=${token}`;
  try {
    await withTimeout(
      deps.queues.notifications.add(
        JOB_NAMES.sendEmail,
        { to: user.email, ...verificationEmail(user.name, link) },
        { jobId: `verify-email-${tokenId}` },
      ),
      ENQUEUE_TIMEOUT_MS,
      'enqueue verification email',
    );
  } catch (err) {
    deps.log.error({ err, userId: user.id }, 'failed to enqueue verification email');
  }

  return user;
}

export async function verifyEmail(deps: AuthDeps, token: string): Promise<void> {
  const verified = await deps.db.transaction().execute(async (trx) => {
    const userId = await consumeEmailToken(trx, hashToken(token), 'VERIFY_EMAIL');
    if (!userId) return false;
    await markEmailVerified(trx, userId);
    return true;
  });

  if (!verified) {
    throw errors.badRequest('This verification link is invalid or has expired');
  }
}

// The only shape of a user that ever leaves the API. Never send password_hash.
export function toPublicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.email_verified_at !== null,
    createdAt: user.created_at.toISOString(),
  };
}
