import { UnrecoverableError } from 'bullmq';
import nodemailer from 'nodemailer';
import { describe, expect, it } from 'vitest';
import { createEmailProcessor } from '../src/processors/email.js';

// jsonTransport "sends" nothing: it returns the message as JSON, perfect for tests.
const mailer = nodemailer.createTransport({ jsonTransport: true });
const sendEmail = createEmailProcessor(mailer, 'TicketForge <no-reply@test.local>');

describe('email processor', () => {
  it('sends a valid email', async () => {
    const result = await sendEmail({
      to: 'sumit@example.com',
      subject: 'Hello',
      text: 'Plain text body',
      html: '<p>HTML body</p>',
    });

    expect(result.messageId).toMatch(/@/);
  });

  it('fails without retry for invalid job data', async () => {
    await expect(sendEmail({ to: 'not-an-email', subject: '' })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });
});
