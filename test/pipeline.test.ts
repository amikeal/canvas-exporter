import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanvasApi, CanvasCourse, ContentExport, GradebookData, Teacher } from '../src/canvas.js';
import { loadPipelineConfig } from '../src/config.js';
import { teacherEmail } from '../src/identity.js';
import { handleJob, scheduleRun, zipTrailerCheck, type Job, type PipelineDeps } from '../src/pipeline.js';
import { MemoryQueue } from '../src/queue.js';
import { LocalSink } from '../src/sink.js';
import { MemoryState } from '../src/state.js';
import { emptyZip, streamOf } from './helpers.js';

const course = { id: 9, name: 'Digital Ethics', code: 'ETH 101', term: 'Fall 2026' };

class FakeCanvas implements CanvasApi {
  courses: CanvasCourse[] = [];
  teachers: Teacher[] = [{ userId: 1, name: 'Ada Lovelace', loginId: 'ada', sectionLimited: false }];
  exportState: ContentExport['workflow_state'] = 'exporting';
  payload: Uint8Array = emptyZip(1000);
  downloads = 0;
  async *listCourses() {
    yield* this.courses;
  }
  async getCourse(id: number) {
    return { id, name: course.name, course_code: course.code };
  }
  async startExport(): Promise<ContentExport> {
    return { id: 77, workflow_state: 'created' };
  }
  async getExport(_c: number, id: number): Promise<ContentExport> {
    return {
      id,
      workflow_state: this.exportState,
      created_at: '2026-11-08T06:30:00Z',
      attachment: this.exportState === 'exported' ? { url: 'https://canvas.example.edu/files/1/download', size: this.payload.length } : undefined,
    };
  }
  async listTeachers() {
    return this.teachers;
  }
  async openDownload() {
    this.downloads++;
    return { body: streamOf(this.payload), size: this.payload.length };
  }
  gradebook: GradebookData = {
    assignments: [{ id: 10, name: 'Essay', pointsPossible: 10 }],
    students: [{ userId: 50, sortableName: 'Student, Sam', loginId: 'sam', sections: ['Section 1'], grades: { current_score: 90 } }],
    submissions: [{ assignmentId: 10, userId: 50, score: 9 }],
  };
  gradebookCalls = 0;
  async getGradebook() {
    this.gradebookCalls++;
    return this.gradebook;
  }
}

let dir: string;
let canvas: FakeCanvas;
let queue: MemoryQueue;
let state: MemoryState;
let deps: PipelineDeps;
let clock: number;
const logs: string[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cx-'));
  canvas = new FakeCanvas();
  queue = new MemoryQueue();
  state = new MemoryState();
  clock = Date.parse('2026-11-08T06:00:00Z');
  logs.length = 0;
  deps = {
    canvas,
    sink: new LocalSink(dir),
    queue,
    state,
    config: { ...loadPipelineConfig({}), retention: 2, startsPerMinute: 2 },
    domain: 'example.edu',
    now: () => new Date(clock),
    log: { info: (m) => logs.push(`info ${m}`), warn: (m, d) => logs.push(`warn ${m} ${JSON.stringify(d)}`), error: (m) => logs.push(`error ${m}`) },
  };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function drain(): Promise<void> {
  for (let i = 0, item = queue.take(); item && i < 50; i++, item = queue.take()) {
    clock += item.delaySec * 1000;
    await handleJob(item.job, deps);
  }
}

const startJob = (): Job => ({ stage: 'start', runId: 'r1', course });

describe('identity mapping', () => {
  it.each([
    ['ada', 'ada@example.edu'],
    ['  Ada.L ', 'ada.l@example.edu'],
    ['ada@Example.edu', 'ada@example.edu'],
  ])('%j -> %s', (login, email) => expect(teacherEmail(login, 'example.edu')).toEqual({ ok: true, email }));

  it.each([undefined, 'ada@gmail.com', 'a b', 'ada@example.edu@x', '-ada', 'ada..x', "o'brien", 'ada+x'])('rejects %j', (login) =>
    expect(teacherEmail(login, 'example.edu').ok).toBe(false),
  );
});

describe('scheduleRun', () => {
  it('enqueues one start job per course, staggered per minute', async () => {
    canvas.courses = [1, 2, 3, 4, 5].map((id) => ({ id, name: `C${id}`, course_code: `C${id}`, term: { id: 1, name: 'Fall' } }));
    expect(await scheduleRun(deps, '1', ['42'], 'r1')).toBe(5);
    expect(queue.items.map((i) => i.delaySec)).toEqual([0, 0, 60, 60, 120]);
    expect(queue.items[0]!.job).toEqual({ stage: 'start', runId: 'r1', course: { id: 1, name: 'C1', code: 'C1', term: 'Fall' } });
  });
});

describe('export lifecycle', () => {
  it('start -> poll with backoff -> transfer -> stored', async () => {
    await queue.send(startJob());
    // Process start and two polls while Canvas is still exporting.
    for (let i = 0; i < 3; i++) {
      const item = queue.take()!;
      clock += item.delaySec * 1000;
      await handleJob(item.job, deps);
    }
    const pending = queue.items[0]!;
    expect(pending.job).toMatchObject({ stage: 'poll', attempt: 2, exportId: 77 });
    expect(pending.delaySec).toBe(Math.min(1800, 120 * 4));
    canvas.exportState = 'exported';
    await drain();

    const folder = join(dir, 'ada@example.edu', 'Fall 2026', 'ETH 101 – Digital Ethics (9)');
    const files = await readdir(folder);
    expect(files.sort()).toEqual(['2026-11-08 export 77.imscc', '2026-11-08 export 77.imscc.meta.json']);
    expect(new Uint8Array(await readFile(join(folder, '2026-11-08 export 77.imscc')))).toEqual(canvas.payload);
    expect(state.runs.map((r) => r.status)).toEqual(['started', 'exported', 'stored']);
    expect(state.runs.at(-1)).toMatchObject({ bytes: canvas.payload.length, recipients: ['ada@example.edu'] });
  });

  it('records Canvas failures and timeouts without retrying forever', async () => {
    canvas.exportState = 'failed';
    await queue.send(startJob());
    await drain();
    expect(state.runs.at(-1)!.status).toBe('failed');

    canvas.exportState = 'exporting';
    deps.config.exportTimeoutSec = 600;
    await queue.send(startJob());
    await drain();
    expect(state.runs.at(-1)!.status).toBe('timeout');
    expect(queue.items).toHaveLength(0);
  });
});

describe('transfer', () => {
  const transferJob: Job = { stage: 'transfer', runId: 'r1', course, exportId: 77 };
  beforeEach(() => {
    canvas.exportState = 'exported';
  });

  it('downloads once and copies to co-teachers; skips unmappable teachers', async () => {
    canvas.teachers = [
      { userId: 1, name: 'Ada', loginId: 'ada', sectionLimited: false },
      { userId: 2, name: 'Grace', loginId: 'grace', sectionLimited: false },
      { userId: 3, name: 'Outsider', loginId: 'someone@gmail.com', sectionLimited: false },
    ];
    await handleJob(transferJob, deps);
    expect(canvas.downloads).toBe(1);
    for (const who of ['ada@example.edu', 'grace@example.edu']) {
      const files = await readdir(join(dir, who, 'Fall 2026', 'ETH 101 – Digital Ethics (9)'));
      expect(files).toContain('2026-11-08 export 77.imscc');
    }
    expect(await readdir(dir)).not.toContain('someone@gmail.com');
    expect(logs.some((l) => l.includes('teacher skipped') && l.includes('"canvasUserId":3'))).toBe(true);
  });

  it('is idempotent: a retried transfer does not download again', async () => {
    await handleJob(transferJob, deps);
    await handleJob(transferJob, deps);
    expect(canvas.downloads).toBe(1);
  });

  it('keeps only the newest N exports per course', async () => {
    for (const id of [71, 72, 73]) {
      await handleJob({ ...transferJob, exportId: id }, deps);
      await new Promise((r) => setTimeout(r, 15)); // distinct mtimes
    }
    const files = (await readdir(join(dir, 'ada@example.edu', 'Fall 2026', 'ETH 101 – Digital Ethics (9)'))).filter((f) => f.endsWith('.imscc'));
    expect(files.sort()).toEqual(['2026-11-08 export 72.imscc', '2026-11-08 export 73.imscc']);
  });

  it('rejects and discards a download that is not a ZIP', async () => {
    canvas.payload = new TextEncoder().encode('<html>Login required</html>');
    await expect(handleJob(transferJob, deps)).rejects.toThrow(/not a ZIP/);
    const folder = join(dir, 'ada@example.edu', 'Fall 2026', 'ETH 101 – Digital Ethics (9)');
    expect(await readdir(folder)).toEqual([]);
  });

  it('records courses with no mappable teacher and stores nothing', async () => {
    canvas.teachers = [{ userId: 3, name: 'No Login', sectionLimited: false }];
    await handleJob(transferJob, deps);
    expect(state.runs.at(-1)!.status).toBe('no-recipients');
    expect(canvas.downloads).toBe(0);
  });
});

describe('grades', () => {
  const folderOf = (who: string) => join(dir, who, 'Fall 2026', 'ETH 101 – Digital Ethics (9)');
  const transferJob: Job = { stage: 'transfer', runId: 'r1', course, exportId: 77 };
  beforeEach(() => {
    canvas.exportState = 'exported';
    deps.config.grades = true;
  });

  it('is off by default: no grades job is queued', async () => {
    deps.config.grades = loadPipelineConfig({}).grades;
    await handleJob(transferJob, deps);
    expect(queue.items).toHaveLength(0);
    expect(canvas.gradebookCalls).toBe(0);
  });

  it('stores a CSV next to the export, named after the export date and id', async () => {
    await handleJob(transferJob, deps);
    expect(queue.items.map((i) => i.job)).toEqual([{ stage: 'grades', runId: 'r1', course, exportId: 77, exportedAt: '2026-11-08T06:30:00.000Z' }]);
    await drain();
    const files = (await readdir(folderOf('ada@example.edu'))).filter((f) => !f.endsWith('.meta.json')).sort();
    expect(files).toEqual(['2026-11-08 export 77.imscc', '2026-11-08 grades 77.csv']);
    const csv = await readFile(join(folderOf('ada@example.edu'), '2026-11-08 grades 77.csv'), 'utf8');
    expect(csv).toContain('Essay (10)');
    expect(csv).toContain('"Student, Sam",50,sam,Section 1,9,90');
    const meta = JSON.parse(await readFile(join(folderOf('ada@example.edu'), '2026-11-08 grades 77.csv.meta.json'), 'utf8'));
    expect(meta).toMatchObject({ canvasExportId: '77', canvasFileKind: 'grades' });
    expect(state.runs.at(-1)).toMatchObject({ grades: 'stored' });
    expect(state.runs.at(-1)!.status).toBeUndefined(); // the export's status is not overwritten
    // Logs carry counts, never names or scores.
    expect(logs.join('\n')).not.toContain('Sam');
  });

  it('withholds grades from section-limited teachers but still gives them the export', async () => {
    canvas.teachers = [
      { userId: 1, name: 'Ada', loginId: 'ada', sectionLimited: false },
      { userId: 2, name: 'Grace', loginId: 'grace', sectionLimited: true },
    ];
    await handleJob(transferJob, deps);
    await drain();
    expect(await readdir(folderOf('ada@example.edu'))).toContain('2026-11-08 grades 77.csv');
    const grace = await readdir(folderOf('grace@example.edu'));
    expect(grace).toContain('2026-11-08 export 77.imscc');
    expect(grace.some((f) => f.includes('grades'))).toBe(false);
    expect(logs.some((l) => l.includes('grades withheld') && l.includes('"canvasUserId":2'))).toBe(true);
    expect(state.runs.at(-1)).toMatchObject({ grades: 'stored', gradesDetail: 'withheld from 1 section-limited teacher(s)' });
  });

  it('records withheld and reads no grades when every teacher is section-limited', async () => {
    canvas.teachers = [{ userId: 2, name: 'Grace', loginId: 'grace', sectionLimited: true }];
    await handleJob(transferJob, deps);
    await drain();
    expect(canvas.gradebookCalls).toBe(0);
    expect(state.runs.at(-1)).toMatchObject({ grades: 'withheld' });
  });

  it('copies to co-teachers and is idempotent on retry', async () => {
    canvas.teachers = [
      { userId: 1, name: 'Ada', loginId: 'ada', sectionLimited: false },
      { userId: 3, name: 'Grace', loginId: 'grace', sectionLimited: false },
    ];
    const gradesJob: Job = { stage: 'grades', runId: 'r1', course, exportId: 77, exportedAt: '2026-11-08T06:30:00Z' };
    await handleJob(gradesJob, deps);
    await handleJob(gradesJob, deps);
    expect(canvas.gradebookCalls).toBe(1);
    for (const who of ['ada@example.edu', 'grace@example.edu']) expect(await readdir(folderOf(who))).toContain('2026-11-08 grades 77.csv');
  });

  it('keeps N of each kind, so CSVs do not crowd out exports', async () => {
    for (const id of [71, 72, 73]) {
      await handleJob({ ...transferJob, exportId: id }, deps);
      await drain();
      await new Promise((r) => setTimeout(r, 15)); // distinct mtimes
    }
    const files = (await readdir(folderOf('ada@example.edu'))).filter((f) => !f.endsWith('.meta.json')).sort();
    expect(files).toEqual(['2026-11-08 export 72.imscc', '2026-11-08 export 73.imscc', '2026-11-08 grades 72.csv', '2026-11-08 grades 73.csv']);
  });
});

describe('zipTrailerCheck', () => {
  it('finds the EOCD record even when it spans chunk boundaries', async () => {
    const zip = emptyZip(200_000);
    const c = zipTrailerCheck();
    await new Response(streamOf(zip.subarray(0, 199_990), zip.subarray(199_990)).pipeThrough(c.stream)).arrayBuffer();
    expect(c.isZip()).toBe(true);
    const n = zipTrailerCheck();
    await new Response(streamOf(new Uint8Array(1000)).pipeThrough(n.stream)).arrayBuffer();
    expect(n.isZip()).toBe(false);
  });
});
