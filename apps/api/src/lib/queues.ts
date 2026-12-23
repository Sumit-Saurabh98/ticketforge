import { Queue } from 'bullmq';
import { QUEUE_NAMES, type SendEmailJob } from '@tf/shared';
import type { Config } from '../config.js';

export type Queues = {
  notifications: Queue<SendEmailJob>;
};

export function createQueues(config: Config): Queues {
  return {
    notifications: new Queue<SendEmailJob>(QUEUE_NAMES.notifications, {
      connection: { url: config.REDIS_QUEUE_URL },
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    }),
  };
}
