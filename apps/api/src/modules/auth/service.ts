import type { User } from '@tf/db';
import type { Db } from '../../lib/db.js';
import { errors } from '../../lib/errors.js';
import { hashPassword } from './password.js';
import { insertUser } from './repo.js';
import type { SignupInput } from './schemas.js';

export type AuthDeps = { db: Db };

export async function signup(deps: AuthDeps, input: SignupInput): Promise<User> {
  const passwordHash = await hashPassword(input.password);

  const user = await insertUser(deps.db, {
    email: input.email,
    name: input.name,
    password_hash: passwordHash,
  });

  if (!user) {
    throw errors.conflict('An account with this email already exists');
  }

  return user;
}

export function toPublicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.email_verified_at !== null,
    createdAt: user.created_at.toISOString(),
  };
}
