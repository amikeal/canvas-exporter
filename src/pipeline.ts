// The export pipeline, independent of the cloud platform: every dependency is injected so
// the same code runs on Cloud Run, in the local runner, and in tests.
//
//   schedule  -> one `start` job per course (staggered)
//   start     -> POST content export, enqueue `poll`
//   poll      -> check export; re-enqueue with backoff, or enqueue `transfer`
//   transfer  -> stream .imscc into each teacher's Shared Drive, prune old copies
//   grades    -> (GRADES_ENABLED) gradebook CSV next to the export, for teachers
//                who can see the whole roster in Canvas

import { randomUUID } from 'node:crypto';
import type { CanvasApi } from './canvas.js';
import type { PipelineConfig } from './config.js';
import { buildGradebookCsv } from './gradebook.js';
import { teacherEmail } from './identity.js';
import { courseFolderPath, courseRef, exportFileName, gradesFileName, type CourseRef } from './names.js';
import type { JobQueue } from './queue.js';
import type { BackupSink, FileMeta, Recipient } from './sink.js';
import type { StateStore } from './state.js';

export type Job =
  | { stage: 'start'; runId: string; course: CourseRef }
  | { stage: 'poll'; runId: string; course: CourseRef; exportId: number; startedAt: string; attempt: number }
  | { stage: 'transfer'; runId: string; course: CourseRef; exportId: number }
  | { stage: 'grades'; runId: string; course: CourseRef; exportId: number; exportedAt: string };

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isStr = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/**
 * Shape-check a job from the queue. Only this service enqueues jobs (Cloud Tasks
 * with an OIDC token for the invoker account), but the body is still validated
 * before any field is used in a Canvas URL or a Drive path.
 */
export function parseJob(raw: unknown): Job {
  const j = raw as Record<string, unknown> | null;
  const c = j?.course as Record<string, unknown> | undefined;
  const ok =
    !!j &&
    isStr(j.runId, 64) &&
    /^[A-Za-z0-9_-]+$/.test(j.runId as string) &&
    !!c &&
    isInt(c.id) &&
    typeof c.name === 'string' &&
    typeof c.code === 'string' &&
    (c.term === undefined || typeof c.term === 'string') &&
    (j.stage === 'start' ||
      (j.stage === 'poll' && isInt(j.exportId) && isStr(j.startedAt, 40) && !Number.isNaN(Date.parse(j.startedAt as string)) && isInt(j.attempt)) ||
      (j.stage === 'transfer' && isInt(j.exportId)) ||
      (j.stage === 'grades' && isInt(j.exportId) && isStr(j.exportedAt, 40) && !Number.isNaN(Date.parse(j.exportedAt as string))));
  if (!ok) throw new Error('malformed job');
  return j as unknown as Job;
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface PipelineDeps {
  canvas: CanvasApi;
  sink: BackupSink;
  queue: JobQueue;
  state: StateStore;
  config: PipelineConfig;
  /** Google Workspace domain used to build recipient addresses. */
  domain: string;
  now: () => Date;
  log: Logger;
}

export function newRunId(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** Enqueue a `start` job per published course in the given terms; returns the count. */
export async function scheduleRun(deps: PipelineDeps, accountId: string, termIds: string[], runId: string): Promise<number> {
  let n = 0;
  for (const termId of termIds) {
    for await (const c of deps.canvas.listCourses(accountId, termId)) {
      const delay = Math.floor(n / deps.config.startsPerMinute) * 60;
      await deps.queue.send({ stage: 'start', runId, course: courseRef(c) }, delay);
      n++;
    }
  }
  deps.log.info('scheduled course exports', { runId, courses: n, terms: termIds.length });
  return n;
}

export async function handleJob(job: Job, deps: PipelineDeps): Promise<void> {
  switch (job.stage) {
    case 'start':
      return start(job, deps);
    case 'poll':
      return poll(job, deps);
    case 'transfer':
      return transfer(job, deps);
    case 'grades':
      return grades(job, deps);
  }
}

async function start(job: Extract<Job, { stage: 'start' }>, deps: PipelineDeps): Promise<void> {
  const exp = await deps.canvas.startExport(job.course.id);
  await deps.state.recordRun({ courseId: job.course.id, runId: job.runId, status: 'started', exportId: exp.id });
  deps.log.info('export started', { courseId: job.course.id, exportId: exp.id });
  await deps.queue.send(
    { stage: 'poll', runId: job.runId, course: job.course, exportId: exp.id, startedAt: deps.now().toISOString(), attempt: 0 },
    deps.config.pollInitialDelaySec,
  );
}

async function poll(job: Extract<Job, { stage: 'poll' }>, deps: PipelineDeps): Promise<void> {
  const exp = await deps.canvas.getExport(job.course.id, job.exportId);
  const base = { courseId: job.course.id, runId: job.runId, exportId: job.exportId };
  if (exp.workflow_state === 'exported') {
    await deps.state.recordRun({ ...base, status: 'exported' });
    await deps.queue.send({ stage: 'transfer', runId: job.runId, course: job.course, exportId: job.exportId });
    return;
  }
  if (exp.workflow_state === 'failed') {
    await deps.state.recordRun({ ...base, status: 'failed', detail: 'Canvas reported the export as failed' });
    deps.log.warn('export failed in Canvas', base);
    return;
  }
  const elapsed = (deps.now().getTime() - Date.parse(job.startedAt)) / 1000;
  if (elapsed > deps.config.exportTimeoutSec) {
    await deps.state.recordRun({ ...base, status: 'timeout', detail: `still ${exp.workflow_state} after ${Math.round(elapsed)}s` });
    deps.log.warn('export timed out', { ...base, state: exp.workflow_state });
    return;
  }
  const delay = Math.min(deps.config.pollMaxDelaySec, deps.config.pollInitialDelaySec * 2 ** Math.min(job.attempt + 1, 10));
  await deps.queue.send({ ...job, attempt: job.attempt + 1 }, delay);
}

async function transfer(job: Extract<Job, { stage: 'transfer' }>, deps: PipelineDeps): Promise<void> {
  const { course, exportId } = job;
  const base = { courseId: course.id, runId: job.runId, exportId };

  // Recipients first: no point downloading for a course with nobody to give it to.
  const recipients: Recipient[] = [];
  for (const t of await deps.canvas.listTeachers(course.id)) {
    const m = teacherEmail(t.loginId, deps.domain);
    if (m.ok) recipients.push({ canvasUserId: t.userId, name: t.name, email: m.email });
    else deps.log.warn('teacher skipped', { courseId: course.id, canvasUserId: t.userId, reason: m.reason });
  }
  if (!recipients.length) {
    await deps.state.recordRun({ ...base, status: 'no-recipients', detail: 'no teacher could be mapped to a Google account' });
    return;
  }
  await withLease(deps, `${course.id}-${exportId}-export`, () => storeExport(job, deps, recipients));
}

async function storeExport(job: Extract<Job, { stage: 'transfer' }>, deps: PipelineDeps, recipients: Recipient[]): Promise<void> {
  const { course, exportId } = job;
  const base = { courseId: course.id, runId: job.runId, exportId };

  // Fresh export record: attachment URLs are short-lived signed links.
  const exp = await deps.canvas.getExport(course.id, exportId);
  if (exp.workflow_state !== 'exported' || !exp.attachment?.url) throw new Error(`export ${exportId} has no downloadable attachment`);
  const exportedAt = exp.created_at ? new Date(exp.created_at) : deps.now();
  const name = exportFileName(exportId, exportedAt);
  const meta: FileMeta = { courseId: course.id, exportId, kind: 'export', size: exp.attachment.size };
  const path = courseFolderPath(course);

  const targets: { r: Recipient; space: string; folder: string; existing?: string }[] = [];
  for (const r of recipients) {
    const space = await deps.sink.prepare(r);
    const folder = await deps.sink.ensureFolder(space, path);
    targets.push({ r, space, folder, existing: await deps.sink.findFile(space, folder, exportId, 'export') });
  }

  // Download once (or reuse a copy stored by an earlier, interrupted attempt), then copy server-side.
  let sourceId = targets.find((t) => t.existing)?.existing;
  let bytes: number | undefined;
  let sha256: string | undefined;
  if (!sourceId) {
    const first = targets[0]!;
    const dl = await deps.canvas.openDownload(exp.attachment.url);
    const check = zipTrailerCheck();
    const stored = await deps.sink.upload(first.space, first.folder, name, dl.body.pipeThrough(check.stream), { ...meta, size: dl.size ?? meta.size });
    const expected = dl.size ?? exp.attachment.size;
    const problem = !check.isZip() ? 'download is not a ZIP archive' : expected && stored.size !== expected ? `size ${stored.size} != expected ${expected}` : undefined;
    if (problem) {
      await deps.sink.discard(first.space, stored.id).catch(() => {});
      throw new Error(`export ${exportId}: ${problem}`);
    }
    first.existing = sourceId = stored.id;
    bytes = stored.size;
    sha256 = stored.sha256;
  }
  for (const t of targets) {
    if (!t.existing) t.existing = await deps.sink.copy(sourceId, t.space, t.folder, name, meta);
  }

  let pruned = 0;
  for (const t of targets) pruned += await deps.sink.prune(t.space, t.folder, deps.config.retention, 'export');

  await deps.state.recordRun({ ...base, status: 'stored', bytes, sha256, recipients: recipients.map((r) => r.email) });
  deps.log.info('export stored', { ...base, recipients: recipients.length, bytes, pruned });
  // A separate job: a gradebook failure is retried on its own and never re-downloads the export.
  if (deps.config.grades) await deps.queue.send({ stage: 'grades', runId: job.runId, course, exportId, exportedAt: exportedAt.toISOString() });
}

async function grades(job: Extract<Job, { stage: 'grades' }>, deps: PipelineDeps): Promise<void> {
  const { course, exportId } = job;
  const base = { courseId: course.id, runId: job.runId, exportId };

  // Only teachers who could see every student's grades in Canvas get the CSV.
  // (Unmappable teachers were already logged by the transfer stage.)
  const recipients: Recipient[] = [];
  let withheld = 0;
  for (const t of await deps.canvas.listTeachers(course.id)) {
    const m = teacherEmail(t.loginId, deps.domain);
    if (!m.ok) continue;
    if (t.sectionLimited) {
      withheld++;
      deps.log.warn('grades withheld from section-limited teacher', { courseId: course.id, canvasUserId: t.userId });
      continue;
    }
    recipients.push({ canvasUserId: t.userId, name: t.name, email: m.email });
  }
  if (!recipients.length) {
    const gradesDetail = withheld ? `all ${withheld} mappable teacher(s) are limited to their sections` : 'no teacher could be mapped to a Google account';
    await deps.state.recordRun({ ...base, grades: 'withheld', gradesDetail });
    return;
  }
  await withLease(deps, `${course.id}-${exportId}-grades`, () => storeGrades(job, deps, recipients, withheld));
}

async function storeGrades(job: Extract<Job, { stage: 'grades' }>, deps: PipelineDeps, recipients: Recipient[], withheld: number): Promise<void> {
  const { course, exportId } = job;
  const base = { courseId: course.id, runId: job.runId, exportId };

  const name = gradesFileName(exportId, new Date(job.exportedAt));
  const path = courseFolderPath(course);
  const targets: { space: string; folder: string; existing?: string }[] = [];
  for (const r of recipients) {
    const space = await deps.sink.prepare(r);
    const folder = await deps.sink.ensureFolder(space, path);
    targets.push({ space, folder, existing: await deps.sink.findFile(space, folder, exportId, 'grades') });
  }

  let sourceId = targets.find((t) => t.existing)?.existing;
  let counts: Record<string, number> = {};
  if (!sourceId) {
    const data = await deps.canvas.getGradebook(course.id);
    const csv = buildGradebookCsv(data);
    const meta: FileMeta = { courseId: course.id, exportId, kind: 'grades', size: csv.length };
    const first = targets[0]!;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(csv);
        c.close();
      },
    });
    const stored = await deps.sink.upload(first.space, first.folder, name, body, meta);
    if (stored.size !== csv.length) {
      await deps.sink.discard(first.space, stored.id).catch(() => {});
      throw new Error(`grades for export ${exportId}: stored ${stored.size} bytes, expected ${csv.length}`);
    }
    first.existing = sourceId = stored.id;
    // Counts only: names and scores never go to logs or the run table.
    counts = { students: data.students.length, assignments: data.assignments.length, bytes: csv.length };
  }
  const meta: FileMeta = { courseId: course.id, exportId, kind: 'grades' };
  for (const t of targets) {
    if (!t.existing) t.existing = await deps.sink.copy(sourceId, t.space, t.folder, name, meta);
  }

  let pruned = 0;
  for (const t of targets) pruned += await deps.sink.prune(t.space, t.folder, deps.config.retention, 'grades');

  const gradesDetail = withheld ? `withheld from ${withheld} section-limited teacher(s)` : undefined;
  await deps.state.recordRun({ ...base, grades: 'stored', gradesDetail });
  deps.log.info('grades stored', { ...base, recipients: recipients.length, withheld, pruned, ...counts });
}

/** Thrown while another attempt holds the lease; the queue retries later. */
export class LeaseBusyError extends Error {}

/**
 * Run `fn` while holding a short exclusive lease on `key`. A queue task whose
 * deadline passed can be retried while the first attempt is still uploading;
 * the lease makes the retry back off instead of storing a second copy. The
 * lease outlives the request timeout, so a crashed holder only blocks until it expires.
 */
async function withLease(deps: PipelineDeps, key: string, fn: () => Promise<void>): Promise<void> {
  const holder = randomUUID();
  if (!(await deps.state.acquireLease(key, deps.config.leaseSec, holder))) {
    throw new LeaseBusyError(`another attempt is still working on ${key}`);
  }
  try {
    await fn();
  } finally {
    await deps.state.releaseLease(key, holder).catch((e) => deps.log.warn('lease release failed', { key, error: (e as Error).message }));
  }
}

/**
 * Pass-through stream that remembers the tail of the data and reports whether it
 * ends with a ZIP end-of-central-directory record (within the last 64 KiB + 22 bytes).
 */
export function zipTrailerCheck(): { stream: TransformStream<Uint8Array, Uint8Array>; isZip(): boolean } {
  const WINDOW = 0xffff + 22;
  let tail: Uint8Array[] = [];
  let tailLen = 0;
  let seen = false;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      tail.push(chunk);
      tailLen += chunk.length;
      while (tail.length > 1 && tailLen - tail[0]!.length >= WINDOW) tailLen -= tail.shift()!.length;
      ctl.enqueue(chunk);
    },
    flush() {
      const buf = Buffer.concat(tail);
      for (let i = buf.length - 22; i >= Math.max(0, buf.length - WINDOW); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
          seen = true;
          break;
        }
      }
      tail = [];
    },
  });
  return { stream, isZip: () => seen };
}
