import { UnrecoverableError } from 'bullmq';
import type { Transporter } from 'nodemailer';
import { SendEmailJob } from '@tf/shared';

export function createEmailProcessor(mailer: Transporter, from: string) {
  return async (data: unknown): Promise<{ messageId: string }> => {
    const parsed = SendEmailJob.safeParse(data);
    if (!parsed.success) {
      // Bad data will never become good data: retrying is pointless, so fail for good.
      throw new UnrecoverableError(`invalid email job: ${parsed.error.message}`);
    }

    const info = await mailer.sendMail({ from, ...parsed.data });
    return { messageId: info.messageId };
  };
}
