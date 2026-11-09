// Local runner: export ONE course end to end using the same pipeline code.
//
//   CANVAS_BASE_URL=... CANVAS_TOKEN=... (or CANVAS_CLIENT_ID/SECRET/REFRESH_TOKEN) GOOGLE_DOMAIN=example.edu \
//     tsx src/local.ts --course 12345 --out out/backups
//
// --out writes to a local directory (no Google access needed).
// --drive uses Google Drive via GOOGLE_* settings and an in-memory drive map.
// Polling delays are shortened locally (--poll seconds, default 15).

import { parseArgs } from 'node:util';
import { CanvasClient, canvasTokenProvider } from './canvas.js';
import { loadCanvasConfig, loadGoogleConfig, loadPipelineConfig } from './config.js';
import { driveTokens } from './adc.js';
import { DriveClient } from './google.js';
import { defaultHttpDeps } from './http.js';
import { courseRef } from './names.js';
import { handleJob, newRunId, type Logger, type PipelineDeps } from './pipeline.js';
import { MemoryQueue } from './queue.js';
import { DriveSink, LocalSink, type BackupSink } from './sink.js';
import { MemoryState } from './state.js';

const { values } = parseArgs({
  options: {
    course: { type: 'string' },
    out: { type: 'string' },
    drive: { type: 'boolean', default: false },
    poll: { type: 'string', default: '15' },
  },
});

if (!values.course || !/^\d+$/.test(values.course) || (!values.out && !values.drive) || (values.out && values.drive)) {
  console.error('usage: tsx src/local.ts --course <id> (--out <dir> | --drive) [--poll <seconds>]');
  process.exit(2);
}

const http = defaultHttpDeps();
const canvasCfg = loadCanvasConfig();
const config = loadPipelineConfig();
const state = new MemoryState();
let sink: BackupSink;
let domain: string;
if (values.drive) {
  const g = loadGoogleConfig();
  domain = g.domain;
  sink = new DriveSink(new DriveClient(driveTokens(g.auth, http), http), state, { prefix: g.drivePrefix, notify: g.notifyInstructors });
} else {
  domain = process.env.GOOGLE_DOMAIN?.trim().toLowerCase() || 'example.edu';
  sink = new LocalSink(values.out!);
}

const log: Logger = {
  info: (m, d) => console.log(`info  ${m}`, d ?? ''),
  warn: (m, d) => console.warn(`warn  ${m}`, d ?? ''),
  error: (m, d) => console.error(`error ${m}`, d ?? ''),
};
const queue = new MemoryQueue();
const canvas = new CanvasClient(canvasCfg.baseUrl, canvasTokenProvider(canvasCfg.baseUrl, canvasCfg.auth, http), http);
const deps: PipelineDeps = { canvas, sink, queue, state, config, domain, now: () => new Date(), log };

const course = await canvas.getCourse(Number(values.course));
console.log(`Course ${course.id}: ${course.course_code} – ${course.name}${course.term ? ` (${course.term.name})` : ''}`);
await queue.send({ stage: 'start', runId: newRunId(new Date()), course: courseRef(course) });

const maxLocalDelay = Number(values.poll) * 1000;
for (let item = queue.take(); item; item = queue.take()) {
  if (item.delaySec) await new Promise((r) => setTimeout(r, Math.min(item!.delaySec * 1000, maxLocalDelay)));
  await handleJob(item.job, deps);
}

const recent = [...state.runs].reverse();
const last = recent.find((r) => r.status);
console.log(`Result: ${last?.status ?? 'unknown'}${last?.detail ? ` — ${last.detail}` : ''}`);
if (last?.bytes) console.log(`${(last.bytes / 1024 ** 2).toFixed(1)} MB, sha256 ${last.sha256}`);
const g = recent.find((r) => r.grades);
if (config.grades) console.log(`Grades: ${g?.grades ?? 'not run'}${g?.gradesDetail ? ` — ${g.gradesDetail}` : ''}`);
process.exit(last?.status === 'stored' && (!config.grades || g?.grades) ? 0 : 1);
