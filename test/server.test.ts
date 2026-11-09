import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, loadGcpConfig, loadPipelineConfig } from '../src/config.js';
import { parseJob, type Job } from '../src/pipeline.js';
import { MemoryQueue } from '../src/queue.js';
import { jsonLogger, type Runtime } from '../src/runtime.js';
import { handleRequest, type Request } from '../src/server.js';
import { LocalSink } from '../src/sink.js';
import { MemoryState } from '../src/state.js';
import { FakeCanvas, course } from './fakes.js';

let dir: string;
let canvas: FakeCanvas;
let queue: MemoryQueue;
let state: MemoryState;
let rt: Runtime;
const lines: string[] = [];
const log = jsonLogger((l) => lines.push(l));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cx-srv-'));
  canvas = new FakeCanvas();
  queue = new MemoryQueue();
  state = new MemoryState();
  lines.length = 0;
  rt = {
    canvas: { baseUrl: 'https://canvas.example.edu', auth: { kind: 'static', token: 't' }, accountId: '1', termIds: ['42'] },
    taskMaxAttempts: 3,
    jobTimeoutSec: 60,
    port: 0,
    deps: { canvas, sink: new LocalSink(dir), queue, state, config: loadPipelineConfig({}), domain: 'example.edu', now: () => new Date('2026-11-08T06:00:05Z') },
  };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const post = (path: string, body: unknown, headers: Record<string, string> = {}): Request => ({
  method: 'POST',
  path,
  headers,
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

describe('POST /schedule', () => {
  it('derives the run id from the scheduled time so a re-delivery repeats the same task names', async () => {
    canvas.courses = [{ id: 1, name: 'A', course_code: 'A1' }];
    const r = await handleRequest(rt, log, post('/schedule', '', { 'x-cloudscheduler-scheduletime': '2026-11-08T06:00:00Z' }));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ runId: '20261108T060000Z', courses: 1 });
    expect(queue.items[0]!.job).toMatchObject({ stage: 'start', runId: '20261108T060000Z' });
  });

  it('falls back to the clock without the Scheduler header', async () => {
    const r = await handleRequest(rt, log, post('/schedule', ''));
    expect(JSON.parse(r.body).runId).toBe('20261108T060005Z');
  });
});

describe('POST /task', () => {
  const start: Job = { stage: 'start', runId: 'r1', course };

  it('runs the job and enqueues the next stage', async () => {
    const r = await handleRequest(rt, log, post('/task', start));
    expect(r.status).toBe(200);
    expect(queue.items[0]!.job).toMatchObject({ stage: 'poll', exportId: 77 });
  });

  it('answers 500 so Cloud Tasks retries, until the last attempt, which is recorded and acknowledged', async () => {
    canvas.startExport = async () => {
      throw new Error('Canvas is down');
    };
    expect((await handleRequest(rt, log, post('/task', start, { 'x-cloudtasks-taskretrycount': '1' }))).status).toBe(500);
    expect(state.runs).toHaveLength(0);

    expect((await handleRequest(rt, log, post('/task', start, { 'x-cloudtasks-taskretrycount': '2' }))).status).toBe(200);
    expect(state.runs.at(-1)).toMatchObject({ courseId: 9, runId: 'r1', status: 'failed', detail: 'start: Canvas is down' });
    const entry = JSON.parse(lines.at(-1)!);
    expect(entry).toMatchObject({ severity: 'ERROR', message: 'job failed permanently', stage: 'start', courseId: 9, attempt: 3 });
  });

  it('records a final grades failure on the grades fields, leaving the export status alone', async () => {
    canvas.exportState = 'exported';
    rt.deps.config.grades = true;
    canvas.getGradebook = async () => {
      throw new Error('403');
    };
    const grades: Job = { stage: 'grades', runId: 'r1', course, exportId: 77, exportedAt: '2026-11-08T06:30:00Z' };
    await handleRequest(rt, log, post('/task', grades, { 'x-cloudtasks-taskretrycount': '2' }));
    expect(state.runs.at(-1)).toMatchObject({ grades: 'failed', gradesDetail: 'grades: 403' });
    expect(state.runs.at(-1)!.status).toBeUndefined();
  });

  it('gives up on a job before the request timeout so the last attempt can still be recorded', async () => {
    rt.jobTimeoutSec = 0.05;
    canvas.startExport = () => new Promise(() => {}); // never settles
    const r = await handleRequest(rt, log, post('/task', start, { 'x-cloudtasks-taskretrycount': '2' }));
    expect(r.status).toBe(200);
    expect(state.runs.at(-1)).toMatchObject({ status: 'failed' });
    expect(state.runs.at(-1)!.detail).toMatch(/abandoned before the request timeout/);
  });

  it('drops malformed bodies instead of retrying them forever', async () => {
    for (const body of ['not json', { stage: 'transfer', runId: 'r1', course }, { stage: 'start', runId: '../x', course }]) {
      expect((await handleRequest(rt, log, post('/task', body))).status).toBe(200);
    }
    expect(lines.filter((l) => l.includes('dropped malformed task'))).toHaveLength(3);
    expect(queue.items).toHaveLength(0);
  });

  it('only routes POST /schedule and POST /task', async () => {
    expect((await handleRequest(rt, log, { ...post('/task', start), method: 'GET' })).status).toBe(405);
    expect((await handleRequest(rt, log, post('/admin', {}))).status).toBe(404);
  });
});

describe('parseJob', () => {
  it.each([
    [{ stage: 'start', runId: 'r1', course }],
    [{ stage: 'poll', runId: 'r1', course, exportId: 1, startedAt: '2026-11-08T06:00:00Z', attempt: 0 }],
    [{ stage: 'transfer', runId: 'r1', course, exportId: 1 }],
    [{ stage: 'grades', runId: 'r1', course, exportId: 1, exportedAt: '2026-11-08T06:00:00Z' }],
  ])('accepts %j', (job) => expect(parseJob(job)).toEqual(job));

  it.each([
    [null],
    [{ stage: 'nuke', runId: 'r1', course }],
    [{ stage: 'poll', runId: 'r1', course, exportId: 1, startedAt: 'yesterday', attempt: 0 }],
    [{ stage: 'transfer', runId: 'r1', course: { ...course, id: '9' }, exportId: 1 }],
    [{ stage: 'transfer', runId: 'r1', course, exportId: -1 }],
  ])('rejects %j', (job) => expect(() => parseJob(job)).toThrow(/malformed/));
});

describe('loadGcpConfig', () => {
  const env = {
    GCP_PROJECT: 'univ-canvas-exporter',
    GCP_LOCATION: 'us-east4',
    TASKS_START_QUEUE: 'cx-start',
    TASKS_WORK_QUEUE: 'cx-work',
    SERVICE_URL: 'https://canvas-exporter-123456.us-east4.run.app/',
    TASKS_INVOKER_SA: 'cx-invoker@univ-canvas-exporter.iam.gserviceaccount.com',
    TASKS_AUDIENCE: 'canvas-exporter',
  };
  it('normalizes valid settings with defaults', () => {
    expect(loadGcpConfig(env)).toMatchObject({ serviceUrl: 'https://canvas-exporter-123456.us-east4.run.app', taskMaxAttempts: 8, dispatchDeadlineSec: 1800, firestoreDatabase: '(default)', port: 8080 });
  });
  it.each([
    ['SERVICE_URL', 'http://canvas-exporter.run.app'],
    ['TASKS_INVOKER_SA', 'someone@gmail.com'],
    ['TASKS_WORK_QUEUE', 'cx work'],
    ['GCP_PROJECT', 'X'],
    ['TASK_DISPATCH_DEADLINE_SEC', '3600'],
  ])('rejects %s=%j', (k, v) => expect(() => loadGcpConfig({ ...env, [k]: v })).toThrow(ConfigError));
});
