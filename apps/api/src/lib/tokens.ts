import { createHash, randomBytes } from 'node:crypto';

// 32 random bytes = 256 bits: impossible to guess, so a fast hash is enough to store it.
export function generateToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
