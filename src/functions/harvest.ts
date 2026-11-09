import { app, type InvocationContext } from '@azure/functions';
import { handleJob, type Job } from '../pipeline.js';
import { QUEUE_NAME } from '../queue.js';
import { contextLogger, runtime } from '../runtime.js';

const STAGES = new Set(['start', 'poll', 'transfer', 'grades']);

function parseJob(raw: unknown): Job {
  const job = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<Job> | null;
  // Queue contents are trusted (only this app writes them) but still shape-checked.
  if (!job || !STAGES.has(job.stage as string) || typeof job.runId !== 'string' || typeof job.course?.id !== 'number') {
    throw new Error('malformed job message');
  }
  return job as Job;
}

// Throwing lets the host retry (host.json maxDequeueCount), then move the
// message to the "harvest-poison" queue.
app.storageQueue('harvest', {
  queueName: QUEUE_NAME,
  connection: 'AzureWebJobsStorage',
  handler: async (message: unknown, ctx: InvocationContext) => {
    const job = parseJob(message);
    const { deps } = runtime();
    const log = contextLogger(ctx);
    try {
      await handleJob(job, { ...deps, log });
    } catch (err) {
      log.error('job failed', { stage: job.stage, courseId: job.course.id, dequeueCount: ctx.triggerMetadata?.dequeueCount, error: (err as Error).message });
      throw err;
    }
  },
});
