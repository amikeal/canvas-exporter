// Job queue. In Azure, a Storage queue: each stage re-enqueues the next one with a
// visibility delay, which is how polling waits without holding a function open.

import { QueueClient } from '@azure/storage-queue';
import type { TokenCredential } from '@azure/identity';
import { createHash } from 'node:crypto';
import { expectOk, fetchWithRetry, type HttpDeps } from './http.js';
import type { Job } from './pipeline.js';

export interface JobQueue {
  send(job: Job, delaySec?: number): Promise<void>;
}

export const QUEUE_NAME = 'harvest';
// Storage queues allow up to 7 days of initial invisibility.
const MAX_DELAY = 7 * 24 * 3600;

export class AzureJobQueue implements JobQueue {
  private readonly client: QueueClient;
  private ready?: Promise<unknown>;

  constructor(queueEndpoint: string, credential: TokenCredential) {
    this.client = new QueueClient(`${queueEndpoint.replace(/\/$/, '')}/${QUEUE_NAME}`, credential);
  }

  async send(job: Job, delaySec = 0): Promise<void> {
    this.ready ??= this.client.createIfNotExists();
    await this.ready;
    // host.json sets messageEncoding "none", so plain JSON matches what the trigger reads.
    await this.client.sendMessage(JSON.stringify(job), {
      visibilityTimeout: Math.min(MAX_DELAY, Math.max(0, Math.round(delaySec))),
      messageTimeToLive: -1,
    });
  }
}

// ---- Google Cloud Tasks ----------------------------------------------------

export interface CloudTasksConfig {
  project: string;
  location: string;
  /** Rate-limited queue for `start` jobs (each one asks Canvas to build an export). */
  startQueue: string;
  /** Queue for poll / transfer / grades, with a concurrency cap. */
  workQueue: string;
  /** Absolute https URL of this service's task endpoint. */
  handlerUrl: string;
  /** Service account whose OIDC token Cloud Tasks attaches (holds run.invoker). */
  invokerServiceAccount: string;
  /** OIDC audience accepted by the Cloud Run service. */
  audience: string;
  dispatchDeadlineSec: number;
}

const TASKS_API = 'https://cloudtasks.googleapis.com/v2';
// scheduleTime may be at most 30 days in the future.
const MAX_TASK_DELAY = 30 * 24 * 3600;

/**
 * Deterministic task id. Cloud Tasks refuses a second task with the same name
 * (for about an hour after the first ran), so a retried handler or a re-delivered
 * Scheduler call that enqueues the same job again is a no-op.
 */
export function taskId(job: Job): string {
  const parts: (string | number)[] = [job.stage, job.runId, job.course.id];
  if (job.stage !== 'start') parts.push(job.exportId);
  if (job.stage === 'poll') parts.push(job.attempt);
  const base = parts.join('-').replace(/[^A-Za-z0-9_-]/g, '_');
  // A hashed prefix spreads names over the key space; sequential names reduce throughput.
  return `${createHash('sha256').update(base).digest('hex').slice(0, 8)}-${base}`.slice(0, 500);
}

export class CloudTasksQueue implements JobQueue {
  constructor(
    private readonly cfg: CloudTasksConfig,
    private readonly token: () => Promise<string>,
    private readonly http: HttpDeps,
    private readonly now: () => number = Date.now,
  ) {}

  async send(job: Job, delaySec = 0): Promise<void> {
    const queue = job.stage === 'start' ? this.cfg.startQueue : this.cfg.workQueue;
    const parent = `projects/${this.cfg.project}/locations/${this.cfg.location}/queues/${queue}`;
    const delay = Math.min(MAX_TASK_DELAY, Math.max(0, Math.round(delaySec)));
    const task = {
      name: `${parent}/tasks/${taskId(job)}`,
      scheduleTime: new Date(this.now() + delay * 1000).toISOString(),
      dispatchDeadline: `${this.cfg.dispatchDeadlineSec}s`,
      httpRequest: {
        url: this.cfg.handlerUrl,
        httpMethod: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify(job)).toString('base64'),
        oidcToken: { serviceAccountEmail: this.cfg.invokerServiceAccount, audience: this.cfg.audience },
      },
    };
    const url = `${TASKS_API}/${parent}/tasks`;
    // Named tasks make the create idempotent, so 5xx and network errors are safe to retry.
    const res = await fetchWithRetry(
      this.http,
      url,
      { method: 'POST', headers: { Authorization: `Bearer ${await this.token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ task }) },
      { idempotent: true },
    );
    if (res.status === 409) {
      await res.body?.cancel().catch(() => {});
      return; // ALREADY_EXISTS: this job is already queued (or just ran)
    }
    await expectOk(res, url);
  }
}

/** In-process queue for the local runner and tests. */
export class MemoryQueue implements JobQueue {
  readonly items: { job: Job; delaySec: number }[] = [];
  async send(job: Job, delaySec = 0): Promise<void> {
    this.items.push({ job: structuredClone(job), delaySec });
  }
  take(): { job: Job; delaySec: number } | undefined {
    return this.items.shift();
  }
}
