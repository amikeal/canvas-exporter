// Durable bookkeeping: which Shared Drive belongs to which Canvas user, and a
// record of every course run (for reporting and troubleshooting).

import { TableClient, type TableEntity } from '@azure/data-tables';
import type { TokenCredential } from '@azure/identity';
import type { Firestore } from '@google-cloud/firestore';

export interface DriveRecord {
  driveId: string;
  email: string;
  name: string;
}

export type RunStatus = 'started' | 'exported' | 'stored' | 'failed' | 'timeout' | 'no-recipients';

/** Outcome of the gradebook CSV, recorded on the same run row as the export. */
export type GradesStatus = 'stored' | 'withheld';

/** Fields left undefined are not written, so the export and grades stages update one row independently. */
export interface RunRecord {
  courseId: number;
  runId: string;
  status?: RunStatus;
  grades?: GradesStatus;
  gradesDetail?: string;
  exportId?: number;
  detail?: string;
  bytes?: number;
  sha256?: string;
  recipients?: string[];
}

export interface StateStore {
  getDrive(canvasUserId: number): Promise<DriveRecord | undefined>;
  putDrive(canvasUserId: number, rec: DriveRecord): Promise<void>;
  recordRun(rec: RunRecord): Promise<void>;
}

export class MemoryState implements StateStore {
  readonly drives = new Map<number, DriveRecord>();
  readonly runs: RunRecord[] = [];
  async getDrive(id: number) {
    return this.drives.get(id);
  }
  async putDrive(id: number, rec: DriveRecord) {
    this.drives.set(id, rec);
  }
  async recordRun(rec: RunRecord) {
    this.runs.push({ ...rec });
  }
}

/** Azure Table Storage, authenticated with the Function's managed identity (no keys). */
export class TableState implements StateStore {
  private readonly drives: TableClient;
  private readonly runs: TableClient;
  private ready?: Promise<unknown>;

  constructor(tableEndpoint: string, credential: TokenCredential) {
    this.drives = new TableClient(tableEndpoint, 'drives', credential);
    this.runs = new TableClient(tableEndpoint, 'runs', credential);
  }

  private init(): Promise<unknown> {
    // createTable is a no-op if the table exists (409 is swallowed by the SDK).
    this.ready ??= Promise.all([this.drives.createTable(), this.runs.createTable()]);
    return this.ready;
  }

  async getDrive(id: number): Promise<DriveRecord | undefined> {
    await this.init();
    try {
      const e = await this.drives.getEntity<DriveRecord>('drive', String(id));
      return { driveId: e.driveId, email: e.email, name: e.name };
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return undefined;
      throw err;
    }
  }

  async putDrive(id: number, rec: DriveRecord): Promise<void> {
    await this.init();
    await this.drives.upsertEntity({ partitionKey: 'drive', rowKey: String(id), ...rec }, 'Replace');
  }

  async recordRun(rec: RunRecord): Promise<void> {
    await this.init();
    const fields: Record<string, unknown> = {
      status: rec.status,
      exportId: rec.exportId,
      detail: rec.detail?.slice(0, 2000),
      bytes: rec.bytes,
      sha256: rec.sha256,
      recipients: rec.recipients?.join(','),
      grades: rec.grades,
      gradesDetail: rec.gradesDetail?.slice(0, 2000),
    };
    const entity: TableEntity = { partitionKey: String(rec.courseId), rowKey: rec.runId };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) entity[k] = v;
    await this.runs.upsertEntity(entity, 'Merge');
  }
}

/** Run-record fields that are set; undefined ones are left as they are on merge. */
function definedFields(rec: RunRecord): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    status: rec.status,
    exportId: rec.exportId,
    detail: rec.detail?.slice(0, 2000),
    bytes: rec.bytes,
    sha256: rec.sha256,
    recipients: rec.recipients,
    grades: rec.grades,
    gradesDetail: rec.gradesDetail?.slice(0, 2000),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

/**
 * Firestore (native mode), authenticated as the Cloud Run service account.
 * Collections: drives/{canvasUserId}, runs/{courseId}_{runId}.
 */
export class FirestoreState implements StateStore {
  constructor(
    private readonly db: Firestore,
    private readonly now: () => number = Date.now,
  ) {}

  async getDrive(id: number): Promise<DriveRecord | undefined> {
    const snap = await this.db.doc(`drives/${id}`).get();
    const d = snap.data() as DriveRecord | undefined;
    return d ? { driveId: d.driveId, email: d.email, name: d.name } : undefined;
  }

  async putDrive(id: number, rec: DriveRecord): Promise<void> {
    await this.db.doc(`drives/${id}`).set({ driveId: rec.driveId, email: rec.email, name: rec.name });
  }

  async recordRun(rec: RunRecord): Promise<void> {
    await this.db
      .doc(`runs/${rec.courseId}_${rec.runId}`)
      .set({ courseId: rec.courseId, runId: rec.runId, ...definedFields(rec), updatedAt: new Date(this.now()) }, { merge: true });
  }
}
