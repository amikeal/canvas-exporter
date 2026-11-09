// HTTP entry points for Cloud Run.
//
//   POST /schedule  Cloud Scheduler (weekly): enqueue a `start` job per course.
//   POST /task      Cloud Tasks: run one pipeline job.
//
// Authentication happens before requests reach this code: ingress is internal
// and only the invoker service account holds run.invoker, presenting an OIDC
// token for the service's custom audience. Cloud Run rejects anything else.
//
// Cloud Tasks retries any non-2xx response and has no dead-letter queue, so on
// the last allowed attempt a failure is written to the run record and answered
// with 200; otherwise it would vanish silently. For the same reason a job that
// runs too long is treated as failed shortly before the request timeout, while
// this code can still answer (the abandoned work keeps its lease until it ends).

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { handleJob, newRunId, parseJob, scheduleRun, type Job, type Logger } from './pipeline.js';
import type { Runtime } from './runtime.js';
import type { StateStore } from './state.js';

const MAX_BODY = 64 * 1024;

export interface Request {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface Reply {
  status: number;
  body: string;
}

const reply = (status: number, body: unknown = ''): Reply => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });

export async function handleRequest(rt: Runtime, log: Logger, req: Request): Promise<Reply> {
  if (req.path !== '/schedule' && req.path !== '/task') return reply(404, 'not found');
  if (req.method !== 'POST') return reply(405, 'method not allowed');
  return req.path === '/schedule' ? schedule(rt, log, req) : task(rt, log, req);
}

async function schedule(rt: Runtime, log: Logger, req: Request): Promise<Reply> {
  if (!rt.canvas.termIds.length) {
    log.warn('CANVAS_TERM_IDS is empty; nothing to export');
    return reply(200, { courses: 0 });
  }
  // The run id comes from the scheduled time, not the clock: if Scheduler re-delivers,
  // the same task names are produced and Cloud Tasks drops the duplicates.
  const scheduled = Date.parse(req.headers['x-cloudscheduler-scheduletime'] ?? '');
  const runId = newRunId(Number.isNaN(scheduled) ? rt.deps.now() : new Date(scheduled));
  try {
    const courses = await scheduleRun({ ...rt.deps, log }, rt.canvas.accountId, rt.canvas.termIds, runId);
    return reply(200, { runId, courses });
  } catch (err) {
    log.error('scheduling failed', { runId, error: (err as Error).message });
    return reply(500, 'scheduling failed');
  }
}

async function task(rt: Runtime, log: Logger, req: Request): Promise<Reply> {
  let job: Job;
  try {
    job = parseJob(JSON.parse(req.body));
  } catch {
    // Retrying cannot fix a bad body; acknowledge so Cloud Tasks drops it.
    log.error('dropped malformed task', { bytes: req.body.length });
    return reply(200, 'dropped');
  }
  const attempt = Number(req.headers['x-cloudtasks-taskretrycount'] ?? 0) + 1;
  const ctx = { stage: job.stage, runId: job.runId, courseId: job.course.id, exportId: 'exportId' in job ? job.exportId : undefined, attempt };
  try {
    await withTimeout(handleJob(job, { ...rt.deps, log }), rt.jobTimeoutSec);
    return reply(200, 'ok');
  } catch (err) {
    const error = (err as Error).message.slice(0, 1000);
    if (attempt < rt.taskMaxAttempts) {
      log.warn('job failed; Cloud Tasks will retry', { ...ctx, maxAttempts: rt.taskMaxAttempts, error });
      return reply(500, 'retry');
    }
    log.error('job failed permanently', { ...ctx, maxAttempts: rt.taskMaxAttempts, error });
    await recordFailure(rt.deps.state, job, error).catch((e) => log.error('could not record failure', { ...ctx, error: (e as Error).message }));
    return reply(200, 'failed');
  }
}

async function withTimeout(work: Promise<void>, sec: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still running after ${sec}s; abandoned before the request timeout`)), sec * 1000);
  });
  // The abandoned job may still reject later; don't let that become an unhandled rejection.
  work.catch(() => {});
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function recordFailure(state: StateStore, job: Job, error: string): Promise<void> {
  const base = { courseId: job.course.id, runId: job.runId, exportId: 'exportId' in job ? job.exportId : undefined };
  const detail = `${job.stage}: ${error}`;
  return job.stage === 'grades' ? state.recordRun({ ...base, grades: 'failed', gradesDetail: detail }) : state.recordRun({ ...base, status: 'failed', detail });
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

export function startServer(rt: Runtime, log: Logger): Server {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    let out: Reply;
    try {
      const body = await readBody(req);
      if (body === undefined) out = reply(413, 'too large');
      else out = await handleRequest(rt, log, { method: req.method ?? 'GET', path, headers: req.headers as Record<string, string | undefined>, body });
    } catch (err) {
      log.error('request failed', { path, error: (err as Error).message });
      out = reply(500, 'error');
    }
    res.writeHead(out.status, { 'Content-Type': out.body.startsWith('{') ? 'application/json' : 'text/plain' }).end(out.body);
  });
  // Cloud Run's request timeout bounds handlers; keep Node from cutting them off first.
  server.requestTimeout = 0;
  server.listen(rt.port, () => log.info('listening', { port: rt.port }));
  return server;
}
