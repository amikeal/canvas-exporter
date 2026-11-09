// Where backups go. DriveSink (production): one Shared Drive per instructor,
// instructor as read-only member. LocalSink (local runner): a directory tree.

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';
import { FOLDER_MIME, q, type DriveClient, type UploadResult } from './google.js';
import type { StateStore } from './state.js';
import { driveName } from './names.js';

export interface Recipient {
  canvasUserId: number;
  name: string;
  email: string;
}

/** What a stored file is. Files stored before kinds existed carry no tag and are exports. */
export type FileKind = 'export' | 'grades';

export const CONTENT_TYPE: Record<FileKind, string> = { export: 'application/zip', grades: 'text/csv' };

export interface FileMeta {
  courseId: number;
  exportId: number;
  kind: FileKind;
  size?: number;
}

export interface Stored {
  id: string;
  size: number;
  md5?: string;
  sha256?: string;
}

export interface BackupSink {
  /** Make sure the recipient has a space they can read; returns its id. */
  prepare(r: Recipient): Promise<string>;
  ensureFolder(spaceId: string, path: string[]): Promise<string>;
  /** Id of an already-stored file of this kind for this export in the folder, if any (idempotent retries). */
  findFile(spaceId: string, folderId: string, exportId: number, kind: FileKind): Promise<string | undefined>;
  upload(spaceId: string, folderId: string, name: string, body: ReadableStream<Uint8Array>, meta: FileMeta): Promise<Stored>;
  /** Server-side copy into another recipient's folder (co-taught courses). */
  copy(fromId: string, spaceId: string, folderId: string, name: string, meta: FileMeta): Promise<string>;
  /** Keep the newest `keep` files of this kind in the folder; returns how many were removed. */
  prune(spaceId: string, folderId: string, keep: number, kind: FileKind): Promise<number>;
  /** Remove a file that failed post-upload checks. */
  discard(spaceId: string, fileId: string): Promise<void>;
}

const props = (m: FileMeta) => ({ canvasCourseId: String(m.courseId), canvasExportId: String(m.exportId), canvasFileKind: m.kind });
const kindOf = (p?: Record<string, string>): FileKind => (p?.canvasFileKind === 'grades' ? 'grades' : 'export');

/** Deterministic UUID-shaped requestId so drive creation is idempotent per Canvas user. */
export function driveRequestId(canvasUserId: number): string {
  const h = createHash('sha256').update(`canvas-exporter:drive:${canvasUserId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class DriveSink implements BackupSink {
  private folders = new Map<string, string>();

  constructor(
    private readonly drive: DriveClient,
    private readonly state: StateStore,
    private readonly opts: { prefix: string; notify: boolean },
  ) {}

  async prepare(r: Recipient): Promise<string> {
    let driveId = (await this.state.getDrive(r.canvasUserId))?.driveId;
    if (!driveId) {
      const name = driveName(this.opts.prefix, r.name, r.email);
      driveId = (await this.drive.findDrive(name)) ?? (await this.drive.createDrive(name, driveRequestId(r.canvasUserId)));
      await this.drive.restrictDrive(driveId);
      await this.state.putDrive(r.canvasUserId, { driveId, email: r.email, name });
    }
    // Re-checked every run: membership is cheap to verify and self-heals manual removals.
    await this.drive.ensureReader(driveId, r.email, this.opts.notify);
    return driveId;
  }

  async ensureFolder(driveId: string, path: string[]): Promise<string> {
    let parent = driveId; // a Shared Drive's root folder id is the drive id
    for (const seg of path) {
      const key = `${parent}/${seg}`;
      let id = this.folders.get(key);
      if (!id) {
        id = await this.drive.ensureFolder(driveId, parent, seg);
        this.folders.set(key, id);
      }
      parent = id;
    }
    return parent;
  }

  async findFile(driveId: string, folderId: string, exportId: number, kind: FileKind): Promise<string | undefined> {
    const files = await this.drive.list(
      driveId,
      `${q(folderId)} in parents and trashed = false and appProperties has { key='canvasExportId' and value=${q(String(exportId))} }`,
    );
    // Untagged legacy files count as exports, so the kind is matched here rather than in the query.
    return files.find((f) => kindOf(f.appProperties) === kind)?.id;
  }

  async upload(_driveId: string, folderId: string, name: string, body: ReadableStream<Uint8Array>, meta: FileMeta): Promise<Stored> {
    const r: UploadResult = await this.drive.upload(folderId, name, body, { appProperties: props(meta), size: meta.size, mimeType: CONTENT_TYPE[meta.kind] });
    return r;
  }

  async copy(fromId: string, _driveId: string, folderId: string, name: string, meta: FileMeta): Promise<string> {
    return this.drive.copy(fromId, folderId, name, props(meta));
  }

  async prune(driveId: string, folderId: string, keep: number, kind: FileKind): Promise<number> {
    // Drive's query language can't test "key exists", so filter on the tag client-side.
    const files = await this.drive.list(driveId, `${q(folderId)} in parents and trashed = false and mimeType != ${q(FOLDER_MIME)}`, 'createdTime desc');
    // Only files this tool created (tagged with canvasExportId) are ever removed; each kind keeps its own N.
    const old = files.filter((f) => f.appProperties?.canvasExportId && kindOf(f.appProperties) === kind).slice(keep);
    for (const f of old) await this.drive.trash(f.id);
    return old.length;
  }

  async discard(_driveId: string, fileId: string): Promise<void> {
    await this.drive.trash(fileId);
  }
}

/** Filesystem sink for the local runner: <root>/<email>/<term>/<course>/<file>. */
export class LocalSink implements BackupSink {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private safe(seg: string): string {
    const s = seg.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').trim();
    return s || '_';
  }

  private inside(...segs: string[]): string {
    const p = resolve(this.root, ...segs);
    if (p !== this.root && !p.startsWith(this.root + sep)) throw new Error('path escapes output directory');
    return p;
  }

  async prepare(r: Recipient): Promise<string> {
    const dir = this.inside(this.safe(r.email));
    await mkdir(dir, { recursive: true });
    return dir;
  }

  async ensureFolder(spaceId: string, path: string[]): Promise<string> {
    const dir = resolve(spaceId, ...path.map((s) => this.safe(s)));
    if (!dir.startsWith(this.root + sep)) throw new Error('path escapes output directory');
    await mkdir(dir, { recursive: true });
    return dir;
  }

  private async metas(folderId: string): Promise<{ meta: string; file?: string; exportId?: string; kind: FileKind }[]> {
    const out = [];
    for (const f of await readdir(folderId)) {
      if (!f.endsWith('.meta.json')) continue;
      const m = JSON.parse(await readFile(join(folderId, f), 'utf8')) as Record<string, string>;
      out.push({ meta: f, file: m.file, exportId: m.canvasExportId, kind: kindOf(m) });
    }
    return out;
  }

  async findFile(_s: string, folderId: string, exportId: number, kind: FileKind): Promise<string | undefined> {
    const m = (await this.metas(folderId)).find((x) => x.exportId === String(exportId) && x.kind === kind && x.file);
    return m ? join(folderId, m.file!) : undefined;
  }

  async upload(_s: string, folderId: string, name: string, body: ReadableStream<Uint8Array>, meta: FileMeta): Promise<Stored> {
    const file = this.safe(name);
    const dest = join(folderId, file);
    const tmp = `${dest}.${randomUUID()}.part`;
    const md5 = createHash('md5');
    const sha = createHash('sha256');
    let size = 0;
    const out = createWriteStream(tmp, { flags: 'wx' });
    const sinkStream = Writable.toWeb(out) as WritableStream<Uint8Array>;
    await body
      .pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctl) {
            md5.update(chunk);
            sha.update(chunk);
            size += chunk.length;
            ctl.enqueue(chunk);
          },
        }),
      )
      .pipeTo(sinkStream);
    await rename(tmp, dest);
    const stored = { id: dest, size, md5: md5.digest('hex'), sha256: sha.digest('hex') };
    await writeFile(`${dest}.meta.json`, JSON.stringify({ ...props(meta), file, size, sha256: stored.sha256, md5: stored.md5 }, null, 2));
    return stored;
  }

  async copy(fromId: string, _s: string, folderId: string, name: string, meta: FileMeta): Promise<string> {
    const bytes = await readFile(fromId);
    const dest = join(folderId, this.safe(name));
    await writeFile(dest, bytes);
    await writeFile(`${dest}.meta.json`, JSON.stringify({ ...props(meta), file: this.safe(name), size: bytes.length }, null, 2));
    return dest;
  }

  async prune(_s: string, folderId: string, keep: number, kind: FileKind): Promise<number> {
    const metas = (await this.metas(folderId)).filter((x) => x.kind === kind).map((x) => x.meta);
    const entries = await Promise.all(metas.map(async (m) => ({ m, t: (await stat(join(folderId, m))).mtimeMs })));
    const old = entries.sort((a, b) => b.t - a.t).slice(keep);
    for (const { m } of old) {
      await rm(join(folderId, m.replace(/\.meta\.json$/, '')), { force: true });
      await rm(join(folderId, m), { force: true });
    }
    return old.length;
  }

  async discard(_s: string, fileId: string): Promise<void> {
    if (!resolve(fileId).startsWith(this.root + sep)) throw new Error('path escapes output directory');
    await rm(fileId, { force: true });
    await rm(`${fileId}.meta.json`, { force: true });
  }
}
