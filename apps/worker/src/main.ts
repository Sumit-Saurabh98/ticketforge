import { UnrecoverableError, Worker } from 'bullmq';
import { JOB_NAMES, QUEUE_NAMES } from '@tf/shared';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createMailer } from './mailer.js';
import { createEmailProcessor } from './processors/email.js';

const SHUTDOWN_TIME_MS = 30_000;

const config = loadConfig();
const log = createLogger(config);
const mailer = createMailer(config);
const sendEmail = createEmailProcessor(mailer, config.MAIL_FROM);

const worker = new Worker(
  QUEUE_NAMES.notifications,
  async (job) => {
    switch (job.name) {
      case JOB_NAMES.sendEmail:
        return sendEmail(job.data);
      default:
        throw new UnrecoverableError(`unknown job name: ${job.name}`);
    }
  },
  {
    connection: { url: config.REDIS_QUEUE_URL },
    concurrency: config.WORKER_CONCURRENCY,
  },
);

worker.on('completed', (job) => {
  log.info({ jobId: job.id, name: job.name }, 'job completed');
});

worker.on('failed', (job, err) => {
  log.warn({ jobId: job?.id, name: job?.name, attempt: job?.attemptsMade, err }, 'job failed');
});

worker.on('error', (err) => {
  log.error({ err }, 'worker error');
});

log.info(
  { queue: QUEUE_NAMES.notifications, concurrency: config.WORKER_CONCURRENCY },
  'worker started',
);

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutdown started');

  const forceExit = setTimeout(() => {
    log.error('shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIME_MS);
  forceExit.unref();

  try {
    await worker.close(); // stops taking new jobs and waits for running ones to finish
    mailer.close();
    log.info('shutdown complete');
    process.exit(0);
  } catch (err) {
    log.error({ err }, 'error during shutdown');
    process.exit(1);
  }
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));
