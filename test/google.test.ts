import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DriveClient, GoogleAuth, q } from '../src/google.js';
import { DriveSink } from '../src/sink.js';
import { MemoryState } from '../src/state.js';
import { fakeHttp, json, streamOf } from './helpers.js';

const KiB = 1024;
const CHUNK = 256 * KiB;

function drive(handler: Parameters<typeof fakeHttp>[0]) {
  const f = fakeHttp((r) => (r.url.startsWith('https://oauth2.googleapis.com/') ? json({ access_token: 'at', expires_in: 3600 }) : handler(r)));
  const auth = new GoogleAuth({ clientId: 'c', clientSecret: 's', refreshToken: 'r' }, f.deps, () => 0);
  return { ...f, client: new DriveClient(auth, f.deps, CHUNK) };
}

/** Fake resumable session that stores bytes and acknowledges with 308 / 200. */
function uploadServer(opts: { md5Override?: string } = {}) {
  const received: Uint8Array[] = [];
  const ranges: string[] = [];
  const handler = (r: Parameters<Parameters<typeof fakeHttp>[0]>[0]) => {
    if (r.method === 'POST' && r.url.includes('/upload/drive/v3/files')) {
      return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/session/abc' } });
    }
    if (r.method === 'PUT') {
      const range = r.headers.get('content-range')!;
      ranges.push(range);
      received.push(r.body!);
      const total = received.reduce((n, b) => n + b.length, 0);
      if (range.endsWith('/*')) return new Response(null, { status: 308, headers: { range: `bytes=0-${total - 1}` } });
      const all = Buffer.concat(received);
      return json({ id: 'file1', size: String(all.length), md5Checksum: opts.md5Override ?? createHash('md5').update(all).digest('hex') });
    }
    if (r.method === 'PATCH') return json({});
    throw new Error(`unexpected ${r.method} ${r.url}`);
  };
  return { handler, received, ranges };
}

describe('GoogleAuth', () => {
  it('caches the access token until near expiry', async () => {
    const f = fakeHttp(() => json({ access_token: 'at', expires_in: 3600 }));
    let now = 0;
    const auth = new GoogleAuth({ clientId: 'c', clientSecret: 's', refreshToken: 'r' }, f.deps, () => now);
    await auth.token();
    now = 3000 * 1000;
    await auth.token();
    expect(f.calls).toHaveLength(1);
    now = 3550 * 1000; // inside the 60 s safety margin
    await auth.token();
    expect(f.calls).toHaveLength(2);
    expect(new URLSearchParams(new TextDecoder().decode(f.calls[0]!.body)).get('grant_type')).toBe('refresh_token');
  });
});

describe('DriveClient.upload', () => {
  it('streams in 256 KiB-multiple chunks with correct Content-Range and verifies MD5', async () => {
    const srv = uploadServer();
    const { client, calls } = drive(srv.handler);
    const data = new Uint8Array(600 * KiB).map((_, i) => i % 251);
    // Deliver in odd-sized pieces to exercise re-chunking.
    const pieces = [data.subarray(0, 100_000), data.subarray(100_000, 400_000), data.subarray(400_000)];
    const res = await client.upload('folder1', 'x.imscc', streamOf(...pieces), { appProperties: { canvasExportId: '7' } });
    expect(srv.ranges).toEqual(['bytes 0-262143/*', 'bytes 262144-524287/*', 'bytes 524288-614399/614400']);
    expect(Buffer.concat(srv.received)).toEqual(Buffer.from(data));
    expect(res).toMatchObject({ id: 'file1', size: 614400, sha256: createHash('sha256').update(data).digest('hex') });
    const init = calls.find((c) => c.method === 'POST' && c.url.includes('uploadType=resumable'))!;
    expect(init.url).toContain('supportsAllDrives=true');
    expect(JSON.parse(new TextDecoder().decode(init.body))).toMatchObject({ parents: ['folder1'], appProperties: { canvasExportId: '7' } });
  });

  it('never sends a full chunk as the final one when size is an exact multiple', async () => {
    const srv = uploadServer();
    const { client } = drive(srv.handler);
    await client.upload('f', 'x', streamOf(new Uint8Array(2 * CHUNK)), { appProperties: {} });
    expect(srv.ranges).toEqual(['bytes 0-262143/*', `bytes 262144-524287/${2 * CHUNK}`]);
  });

  it('trashes the file and fails on MD5 mismatch', async () => {
    const srv = uploadServer({ md5Override: 'deadbeef' });
    const { client, calls } = drive(srv.handler);
    await expect(client.upload('f', 'x', streamOf(new Uint8Array(10)), { appProperties: {} })).rejects.toThrow(/Checksum mismatch/);
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toContain('/files/file1');
    expect(JSON.parse(new TextDecoder().decode(patch.body))).toEqual({ trashed: true });
  });
});

describe('DriveClient shared drives', () => {
  it('escapes query literals', () => {
    expect(q("O'Brien \\ x")).toBe("'O\\'Brien \\\\ x'");
  });

  it('recovers from a 409 on create by looking the drive up', async () => {
    const { client } = drive((r) =>
      r.method === 'POST' ? new Response('{"error":"exists"}', { status: 409 }) : json({ drives: [{ id: 'd9', name: 'Canvas Backups – A (a)' }] }),
    );
    expect(await client.createDrive('Canvas Backups – A (a)', 'req')).toBe('d9');
  });

  it('adds a reader only when missing', async () => {
    const perms = [{ emailAddress: 'robot@example.edu', role: 'organizer' }];
    const { client, calls } = drive((r) => (r.method === 'GET' ? json({ permissions: perms }) : json({ id: 'p1' })));
    expect(await client.ensureReader('d1', 'ada@example.edu', false)).toBe('added');
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/permissions'))!;
    expect(new URL(post.url).searchParams.get('sendNotificationEmail')).toBe('false');
    expect(JSON.parse(new TextDecoder().decode(post.body))).toEqual({ type: 'user', role: 'reader', emailAddress: 'ada@example.edu' });
    perms.push({ emailAddress: 'Ada@example.edu', role: 'reader' });
    expect(await client.ensureReader('d1', 'ada@example.edu', false)).toBe('present');
  });

  it('restricts drives to domain users and members', async () => {
    const { client, calls } = drive(() => json({}));
    await client.restrictDrive('d1');
    expect(JSON.parse(new TextDecoder().decode(calls.at(-1)!.body))).toEqual({ restrictions: { domainUsersOnly: true, driveMembersOnly: true } });
  });
});

describe('DriveSink file kinds', () => {
  it('uploads the grades CSV as text/csv (no conversion) tagged with its kind', async () => {
    const srv = uploadServer();
    const { client, calls } = drive(srv.handler);
    const sink = new DriveSink(client, new MemoryState(), { prefix: 'Canvas Backups', notify: false });
    await sink.upload('d', 'folder1', 'g.csv', streamOf(new Uint8Array([1, 2])), { courseId: 9, exportId: 7, kind: 'grades', size: 2 });
    const init = calls.find((c) => c.method === 'POST' && c.url.includes('uploadType=resumable'))!;
    expect(init.headers.get('x-upload-content-type')).toBe('text/csv');
    const body = JSON.parse(new TextDecoder().decode(init.body));
    expect(body.mimeType).toBe('text/csv');
    expect(body.appProperties).toEqual({ canvasCourseId: '9', canvasExportId: '7', canvasFileKind: 'grades' });
  });

  it('prunes each kind separately; untagged legacy files count as exports; foreign files are never touched', async () => {
    const files = [
      { id: 'e3', appProperties: { canvasExportId: '3', canvasFileKind: 'export' } },
      { id: 'g3', appProperties: { canvasExportId: '3', canvasFileKind: 'grades' } },
      { id: 'e2', appProperties: { canvasExportId: '2' } },
      { id: 'g2', appProperties: { canvasExportId: '2', canvasFileKind: 'grades' } },
      { id: 'mine', appProperties: {} },
      { id: 'e1', appProperties: { canvasExportId: '1', canvasFileKind: 'export' } },
    ];
    const trashed: string[] = [];
    const { client } = drive((r) => {
      if (r.method === 'GET') return json({ files });
      if (r.method === 'PATCH') {
        trashed.push(new URL(r.url).pathname.split('/').pop()!);
        return json({});
      }
      throw new Error(`unexpected ${r.method}`);
    });
    const sink = new DriveSink(client, new MemoryState(), { prefix: 'Canvas Backups', notify: false });
    expect(await sink.prune('d', 'f', 1, 'grades')).toBe(1);
    expect(trashed).toEqual(['g2']);
    trashed.length = 0;
    expect(await sink.prune('d', 'f', 1, 'export')).toBe(2);
    expect(trashed).toEqual(['e2', 'e1']);
    // The fake ignores the query; this checks the client-side kind match (e3 comes first but is an export).
    expect(await sink.findFile('d', 'f', 3, 'grades')).toBe('g3');
  });
});
