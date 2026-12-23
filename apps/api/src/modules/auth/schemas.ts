import { z } from 'zod';
import { isCommonPassword } from './password.js';

export const SignupBody = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(256, 'Password must be at most 256 characters')
    .refine((p) => !isCommonPassword(p), 'This password is too common'),
  name: z.string().trim().min(1).max(100),
});

export type SignupInput = z.infer<typeof SignupBody>;

export const VerifyEmailBody = z.object({
  token: z.string().min(1).max(100),
});
