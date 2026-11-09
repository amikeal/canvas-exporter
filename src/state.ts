// Durable bookkeeping: which Shared Drive belongs to which Canvas user, and a
// record of every course run (for reporting and troubleshooting).

import type { Firestore } from '@google-cloud/firestore';

export interface DriveRecord {
  driveId: string;
  email: string;
  name: string;
}

export type RunStatus = 'started' | 'exported' | 'stored' | 'failed' | 'timeout' | 'no-recipients';

/** Outcome of the gradebook CSV, recorded on the same run row as the export. */
export type GradesStatus = 'stored' | 'withheld' | 'failed';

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
  /** Take an exclusive lease on `key` for `ttlSec`; false if someone else holds an unexpired one. */
  acquireLease(key: string, ttlSec: number, holder: string): Promise<boolean>;
  /** Release the lease if `holder` still owns it. */
  releaseLease(key: string, holder: string): Promise<void>;
}

export class MemoryState implements StateStore {
  readonly drives = new Map<number, DriveRecord>();
  readonly runs: RunRecord[] = [];
  readonly leases = new Map<string, { holder: string; expires: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  async acquireLease(key: string, ttlSec: number, holder: string) {
    const l = this.leases.get(key);
    if (l && l.holder !== holder && l.expires > this.now()) return false;
    this.leases.set(key, { holder, expires: this.now() + ttlSec * 1000 });
    return true;
  }
  async releaseLease(key: string, holder: string) {
    if (this.leases.get(key)?.holder === holder) this.leases.delete(key);
  }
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

  /** leases/{key}: read-check-write in a transaction, so two attempts can't both win. */
  async acquireLease(key: string, ttlSec: number, holder: string): Promise<boolean> {
    const ref = this.db.doc(`leases/${key}`);
    return this.db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data() as { holder?: string; expires?: number } | undefined;
      const now = this.now();
      if (cur?.holder && cur.holder !== holder && (cur.expires ?? 0) > now) return false;
      tx.set(ref, { holder, expires: now + ttlSec * 1000 });
      return true;
    });
  }

  async releaseLease(key: string, holder: string): Promise<void> {
    const ref = this.db.doc(`leases/${key}`);
    await this.db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data() as { holder?: string } | undefined;
      if (cur?.holder === holder) tx.delete(ref);
    });
  }
}
