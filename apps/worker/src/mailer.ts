import nodemailer from 'nodemailer';
import type { Config } from './config.js';

export function createMailer(config: Config) {
  return nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    ...(config.SMTP_USER && {
      auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD },
    }),
  });
}
