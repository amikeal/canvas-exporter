// Job queue. In Azure, a Storage queue: each stage re-enqueues the next one with a
// visibility delay, which is how polling waits without holding a function open.

import { QueueClient } from '@azure/storage-queue';
import type { TokenCredential } from '@azure/identity';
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
