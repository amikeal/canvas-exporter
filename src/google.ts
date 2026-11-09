// Google OAuth (refresh token of the dedicated robot Workspace user, or the service
// account via src/adc.ts) and a small Drive v3 client. No domain-wide delegation:
// everything happens as that one identity, which organizes the backup Shared Drives.

import { createHash } from 'node:crypto';
import { expectOk, fetchWithRetry, HttpError, type HttpDeps } from './http.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** Anything that yields a Google access token for the Drive scope. */
export interface AccessTokenSource {
  token(): Promise<string>;
}

/** OAuth refresh-token flow for the robot Workspace user. */
export class GoogleAuth implements AccessTokenSource {
  private cached?: { token: string; expires: number };

  constructor(
    private readonly creds: { clientId: string; clientSecret: string; refreshToken: string },
    private readonly http: HttpDeps,
    private readonly now: () => number = Date.now,
  ) {}

  async token(): Promise<string> {
    if (this.cached && this.cached.expires - 60_000 > this.now()) return this.cached.token;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
      refresh_token: this.creds.refreshToken,
    });
    const res = await fetchWithRetry(this.http, TOKEN_URL, { method: 'POST', body }, { idempotent: true });
    if (!res.ok) {
      // The body of a failed token exchange is safe to surface (error code only), but keep it short.
      const text = (await res.text()).slice(0, 200);
      throw new Error(`Google token refresh failed (HTTP ${res.status}): ${text}`);
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.cached = { token: json.access_token, expires: this.now() + json.expires_in * 1000 };
    return json.access_token;
  }
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType?: string;
  createdTime?: string;
  size?: string;
  md5Checksum?: string;
  appProperties?: Record<string, string>;
}

export interface UploadResult {
  id: string;
  size: number;
  md5: string;
  sha256: string;
}

/** Escape a value for a Drive `q` string literal. */
export function q(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

// Chunks must be multiples of 256 KiB except the last.
const CHUNK = 16 * 1024 * 1024;

export class DriveClient {
  constructor(
    private readonly auth: AccessTokenSource,
    private readonly http: HttpDeps,
    private readonly chunkSize = CHUNK,
  ) {
    if (chunkSize % (256 * 1024) !== 0) throw new Error('chunkSize must be a multiple of 256 KiB');
  }

  private async call<T>(method: string, path: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
    const url = `${DRIVE}${path}?${new URLSearchParams({ supportsAllDrives: 'true', ...opts.query })}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.auth.token()}` };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchWithRetry(
      this.http,
      url,
      { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) },
      { idempotent: method === 'GET' || method === 'PATCH' || method === 'DELETE' },
    );
    await expectOk(res, url);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  // ---- shared drives ------------------------------------------------------

  async findDrive(name: string): Promise<string | undefined> {
    const r = await this.call<{ drives: { id: string; name: string }[] }>('GET', '/drives', {
      query: { q: `name = ${q(name)}`, pageSize: '10' },
    });
    return r.drives.find((d) => d.name === name)?.id;
  }

  /**
   * Create a Shared Drive. `requestId` makes the create idempotent; Drive answers
   * 409 if that requestId already produced a drive, in which case we look it up.
   */
  async createDrive(name: string, requestId: string): Promise<string> {
    try {
      const d = await this.call<{ id: string }>('POST', '/drives', { query: { requestId }, body: { name } });
      return d.id;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        const id = await this.findDrive(name);
        if (id) return id;
      }
      throw e;
    }
  }

  /** Only domain users, and only drive members, may access files in the drive. */
  async restrictDrive(driveId: string): Promise<void> {
    await this.call('PATCH', `/drives/${encodeURIComponent(driveId)}`, {
      body: { restrictions: { domainUsersOnly: true, driveMembersOnly: true } },
    });
  }

  async ensureReader(driveId: string, email: string, notify: boolean): Promise<'added' | 'present'> {
    const r = await this.call<{ permissions: { emailAddress?: string; role: string }[] }>('GET', `/files/${encodeURIComponent(driveId)}/permissions`, {
      query: { fields: 'permissions(emailAddress,role)', pageSize: '100' },
    });
    if (r.permissions.some((p) => p.emailAddress?.toLowerCase() === email)) return 'present';
    await this.call('POST', `/files/${encodeURIComponent(driveId)}/permissions`, {
      query: { sendNotificationEmail: String(notify) },
      body: { type: 'user', role: 'reader', emailAddress: email },
    });
    return 'added';
  }

  // ---- files & folders ----------------------------------------------------

  async list(driveId: string, query: string, orderBy?: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.call<{ files: DriveFile[]; nextPageToken?: string }>('GET', '/files', {
        query: {
          q: query,
          corpora: 'drive',
          driveId,
          includeItemsFromAllDrives: 'true',
          pageSize: '200',
          fields: 'nextPageToken,files(id,name,mimeType,createdTime,size,md5Checksum,appProperties)',
          ...(orderBy ? { orderBy } : {}),
          ...(pageToken ? { pageToken } : {}),
        },
      });
      out.push(...r.files);
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  async ensureFolder(driveId: string, parentId: string, name: string): Promise<string> {
    const found = await this.list(driveId, `${q(parentId)} in parents and name = ${q(name)} and mimeType = ${q(FOLDER_MIME)} and trashed = false`);
    if (found[0]) return found[0].id;
    const f = await this.call<{ id: string }>('POST', '/files', { body: { name, mimeType: FOLDER_MIME, parents: [parentId] } });
    return f.id;
  }

  async copy(fileId: string, parentId: string, name: string, appProperties: Record<string, string>): Promise<string> {
    const f = await this.call<{ id: string }>('POST', `/files/${encodeURIComponent(fileId)}/copy`, {
      body: { name, parents: [parentId], appProperties },
    });
    return f.id;
  }

  /** Move to the drive's trash (recoverable for 30 days) rather than delete. */
  async trash(fileId: string): Promise<void> {
    await this.call('PATCH', `/files/${encodeURIComponent(fileId)}`, { body: { trashed: true } });
  }

  /**
   * Resumable upload streamed from `body`, buffering at most one chunk. MD5 and
   * SHA-256 are computed on the fly; the MD5 is checked against Drive's own and
   * the file is trashed on mismatch.
   */
  async upload(
    parentId: string,
    name: string,
    body: ReadableStream<Uint8Array>,
    meta: { appProperties: Record<string, string>; size?: number; mimeType?: string },
  ): Promise<UploadResult> {
    const mimeType = meta.mimeType ?? 'application/zip';
    const init = new URLSearchParams({ uploadType: 'resumable', supportsAllDrives: 'true', fields: 'id,size,md5Checksum' });
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.auth.token()}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
    };
    if (meta.size) headers['X-Upload-Content-Length'] = String(meta.size);
    const startUrl = `${UPLOAD}?${init}`;
    const start = await expectOk(
      await fetchWithRetry(this.http, startUrl, {
        method: 'POST',
        headers,
        // A non-Google mimeType: Drive stores the bytes as-is and never converts (e.g. CSV to a Sheet).
        body: JSON.stringify({ name, parents: [parentId], mimeType, appProperties: meta.appProperties }),
      }, { idempotent: true }),
      startUrl,
    );
    const session = start.headers.get('location');
    if (!session) throw new Error('Drive did not return an upload session');

    const md5 = createHash('md5');
    const sha = createHash('sha256');
    const reader = body.getReader();
    let buf = new Uint8Array(0);
    let parts: Uint8Array[] = [];
    let pending = 0;
    let offset = 0;
    let done = false;
    let result: DriveFile | undefined;

    while (!result) {
      // Fill until we hold MORE than one chunk (so a full chunk is never the last one)
      // or the stream ends. Parts are concatenated once per chunk, not per read.
      while (!done && buf.length + pending <= this.chunkSize) {
        const r = await reader.read();
        if (r.done) done = true;
        else {
          md5.update(r.value);
          sha.update(r.value);
          parts.push(r.value);
          pending += r.value.length;
        }
      }
      if (pending) {
        buf = Buffer.concat([buf, ...parts]);
        parts = [];
        pending = 0;
      }
      const last = done;
      const piece = last ? buf : buf.subarray(0, this.chunkSize);
      const total = last ? String(offset + piece.length) : '*';
      const range = piece.length ? `bytes ${offset}-${offset + piece.length - 1}/${total}` : `bytes */${total}`;
      const res = await this.putChunk(session, piece, range);
      if (res.status === 308) {
        // Drive tells us how much it has; resume from there (normally == offset + piece.length).
        const got = /bytes=0-(\d+)/.exec(res.headers.get('range') ?? '');
        const committed = got ? Number(got[1]) + 1 : offset;
        if (committed < offset || committed > offset + piece.length) throw new Error(`Unexpected upload range ${res.headers.get('range')}`);
        buf = buf.subarray(committed - offset);
        offset = committed;
        if (last && !buf.length) throw new Error('Upload incomplete after final chunk');
        continue;
      }
      result = (await (await expectOk(res, session)).json()) as DriveFile;
    }

    const md5Hex = md5.digest('hex');
    if (result.md5Checksum && result.md5Checksum !== md5Hex) {
      await this.trash(result.id).catch(() => {});
      throw new Error(`Checksum mismatch after upload of ${name}; uploaded copy trashed`);
    }
    return { id: result.id, size: offset + buf.length, md5: md5Hex, sha256: sha.digest('hex') };
  }

  private async putChunk(session: string, piece: Uint8Array, range: string): Promise<Response> {
    // Retried on 5xx/network; a resumable session tolerates re-sending the same range.
    return fetchWithRetry(
      this.http,
      session,
      { method: 'PUT', headers: { 'Content-Range': range, 'Content-Length': String(piece.length) }, body: piece },
      { idempotent: true },
    );
  }
}
