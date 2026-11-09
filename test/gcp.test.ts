import type { Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import type { Job } from '../src/pipeline.js';
import { CloudTasksQueue, taskId, type CloudTasksConfig } from '../src/queue.js';
import { FirestoreState, MemoryState } from '../src/state.js';
import { fakeHttp, json } from './helpers.js';

const course = { id: 9, name: 'Digital Ethics', code: 'ETH 101', term: 'Fall 2026' };
const cfg: CloudTasksConfig = {
  project: 'proj',
  location: 'us-east4',
  startQueue: 'cx-start',
  workQueue: 'cx-work',
  handlerUrl: 'https://canvas-exporter-123.us-east4.run.app/task',
  invokerServiceAccount: 'cx-invoker@proj.iam.gserviceaccount.com',
  audience: 'canvas-exporter',
  dispatchDeadlineSec: 1800,
};

describe('taskId', () => {
  it('is deterministic per job and differs per stage, export and poll attempt', () => {
    const start: Job = { stage: 'start', runId: '20261108T060000Z', course };
    const poll: Job = { stage: 'poll', runId: '20261108T060000Z', course, exportId: 77, startedAt: 'x', attempt: 2 };
    expect(taskId(start)).toBe(taskId({ ...start }));
    expect(taskId(start)).toMatch(/^[0-9a-f]{8}-start-20261108T060000Z-9$/);
    expect(taskId(poll)).toMatch(/-poll-20261108T060000Z-9-77-2$/);
    expect(taskId(poll)).not.toBe(taskId({ ...poll, attempt: 3 }));
    expect(taskId({ ...poll, startedAt: 'other' })).toBe(taskId(poll)); // timing fields don't change identity
  });

  it('only uses characters Cloud Tasks allows', () => {
    expect(taskId({ stage: 'start', runId: 'r:1/../x', course })).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('CloudTasksQueue', () => {
  it('creates a named, OIDC-authenticated task on the queue for the stage', async () => {
    const { deps, calls } = fakeHttp(() => json({}));
    const q = new CloudTasksQueue(cfg, async () => 'at', deps, () => Date.parse('2026-11-08T06:00:00Z'));
    const job: Job = { stage: 'poll', runId: 'r1', course, exportId: 77, startedAt: 's', attempt: 0 };
    await q.send(job, 120);
    await q.send({ stage: 'start', runId: 'r1', course });

    expect(calls[0]!.url).toBe('https://cloudtasks.googleapis.com/v2/projects/proj/locations/us-east4/queues/cx-work/tasks');
    expect(calls[1]!.url).toContain('/queues/cx-start/tasks');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer at');
    const { task } = JSON.parse(new TextDecoder().decode(calls[0]!.body));
    expect(task.name).toBe(`projects/proj/locations/us-east4/queues/cx-work/tasks/${taskId(job)}`);
    expect(task.scheduleTime).toBe('2026-11-08T06:02:00.000Z');
    expect(task.dispatchDeadline).toBe('1800s');
    expect(task.httpRequest).toMatchObject({
      url: cfg.handlerUrl,
      httpMethod: 'POST',
      oidcToken: { serviceAccountEmail: cfg.invokerServiceAccount, audience: 'canvas-exporter' },
    });
    expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString())).toEqual(job);
  });

  it('treats ALREADY_EXISTS as success and retries server errors', async () => {
    let n = 0;
    const { deps, calls } = fakeHttp(() => (++n === 1 ? new Response('', { status: 503 }) : new Response('{}', { status: 409 })));
    await new CloudTasksQueue(cfg, async () => 'at', deps).send({ stage: 'start', runId: 'r1', course });
    expect(calls).toHaveLength(2);
  });

  it('surfaces other errors', async () => {
    const { deps } = fakeHttp(() => new Response('denied', { status: 403 }));
    await expect(new CloudTasksQueue(cfg, async () => 'at', deps).send({ stage: 'start', runId: 'r1', course })).rejects.toThrow(/HTTP 403/);
  });
});

/** Just enough of the Firestore client for FirestoreState. */
function fakeFirestore() {
  const docs = new Map<string, Record<string, unknown>>();
  type Ref = { path: string };
  const snap = (path: string) => ({ exists: docs.has(path), data: () => docs.get(path) });
  const db = {
    doc: (path: string) => ({
      path,
      get: async () => snap(path),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        docs.set(path, opts?.merge ? { ...docs.get(path), ...data } : data);
      },
    }),
    // Serial fake: enough to check the read-check-write logic, not Firestore's concurrency control.
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        get: async (r: Ref) => snap(r.path),
        set: (r: Ref, data: Record<string, unknown>) => docs.set(r.path, data),
        delete: (r: Ref) => docs.delete(r.path),
      }),
  };
  return { docs, db: db as unknown as Firestore };
}

describe('FirestoreState', () => {
  it('stores drives and merges run records without clobbering earlier fields', async () => {
    const { docs, db } = fakeFirestore();
    const s = new FirestoreState(db, () => 0);
    expect(await s.getDrive(5)).toBeUndefined();
    await s.putDrive(5, { driveId: 'd', email: 'a@example.edu', name: 'n' });
    expect(await s.getDrive(5)).toEqual({ driveId: 'd', email: 'a@example.edu', name: 'n' });

    await s.recordRun({ courseId: 9, runId: 'r1', status: 'stored', bytes: 10, recipients: ['a@example.edu'] });
    await s.recordRun({ courseId: 9, runId: 'r1', grades: 'stored' });
    expect(docs.get('runs/9_r1')).toMatchObject({ courseId: 9, runId: 'r1', status: 'stored', bytes: 10, grades: 'stored', recipients: ['a@example.edu'] });
  });
});

describe('leases', () => {
  it.each([
    ['MemoryState', (now: () => number) => new MemoryState(now)],
    ['FirestoreState', (now: () => number) => new FirestoreState(fakeFirestore().db, now)],
  ])('%s: exclusive until released or expired; re-entrant for the same holder', async (_name, make) => {
    let now = 0;
    const s = make(() => now);
    expect(await s.acquireLease('k', 60, 'a')).toBe(true);
    expect(await s.acquireLease('k', 60, 'b')).toBe(false);
    expect(await s.acquireLease('k', 60, 'a')).toBe(true);
    await s.releaseLease('k', 'b'); // not the holder: no effect
    expect(await s.acquireLease('k', 60, 'b')).toBe(false);
    now = 61_000;
    expect(await s.acquireLease('k', 60, 'b')).toBe(true); // a's lease expired
    await s.releaseLease('k', 'b');
    expect(await s.acquireLease('k', 60, 'c')).toBe(true);
  });
});
