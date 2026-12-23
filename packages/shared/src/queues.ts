import { z } from 'zod';

// One place for queue and job names, so the API (producer) and the worker (consumer) can't drift apart.
export const QUEUE_NAMES = {
  notifications: 'notifications',
} as const;

export const JOB_NAMES = {
  sendEmail: 'email.send',
} as const;

export const SendEmailJob = z.object({
  to: z.email(),
  subject: z.string().min(1),
  text: z.string().min(1),
  html: z.string().min(1),
});

export type SendEmailJob = z.infer<typeof SendEmailJob>;
