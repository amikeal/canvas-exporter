import { describe, expect, it } from 'vitest';
import { CanvasClient, CanvasOAuth, nextLink, staticToken } from '../src/canvas.js';
import { fakeHttp, json } from './helpers.js';

const BASE = 'https://canvas.example.edu';

describe('nextLink', () => {
  it('finds rel=next on the same origin', () => {
    const h = `<${BASE}/api/v1/x?page=2>; rel="next", <${BASE}/api/v1/x?page=9>; rel="last"`;
    expect(nextLink(h, BASE)).toBe(`${BASE}/api/v1/x?page=2`);
    expect(nextLink(`<${BASE}/x?page=9>; rel="last"`, BASE)).toBeUndefined();
  });
  it('refuses to follow pagination to another origin (token would leak)', () => {
    expect(() => nextLink('<https://evil.example.com/x>; rel="next"', BASE)).toThrow(/another origin/);
  });
});

describe('CanvasClient', () => {
  it('lists published courses in a term across pages with the bearer token', async () => {
    const { deps, calls } = fakeHttp((r) =>
      r.url.includes('page=2')
        ? json([{ id: 2, name: 'B', course_code: 'B1' }])
        : json([{ id: 1, name: 'A', course_code: 'A1', term: { id: 5, name: 'Fall' } }], {
            headers: { link: `<${BASE}/api/v1/accounts/1/courses?page=2>; rel="next"` },
          }),
    );
    const c = new CanvasClient(BASE, staticToken('tok'), deps);
    const ids: number[] = [];
    for await (const course of c.listCourses('1', '42')) ids.push(course.id);
    expect(ids).toEqual([1, 2]);
    const u = new URL(calls[0]!.url);
    expect(u.pathname).toBe('/api/v1/accounts/1/courses');
    expect(u.searchParams.get('enrollment_term_id')).toBe('42');
    expect(u.searchParams.get('published')).toBe('true');
    expect(u.searchParams.getAll('include[]')).toEqual(['term']);
    expect(calls.every((r) => r.headers.get('authorization') === 'Bearer tok')).toBe(true);
  });

  it('starts a common cartridge export without notifying the instructor', async () => {
    const { deps, calls } = fakeHttp(() => json({ id: 77, workflow_state: 'created' }));
    const exp = await new CanvasClient(BASE, staticToken('tok'), deps).startExport(9);
    expect(exp.id).toBe(77);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`${BASE}/api/v1/courses/9/content_exports`);
    const form = new URLSearchParams(new TextDecoder().decode(calls[0]!.body));
    expect(form.get('export_type')).toBe('common_cartridge');
    expect(form.get('skip_notifications')).toBe('true');
  });

  it('retries Canvas throttling (403 Rate Limit Exceeded, 429 Retry-After) but not a POST 500', async () => {
    let n = 0;
    const { deps, sleeps } = fakeHttp(() => {
      n++;
      if (n === 1) return new Response('403 Forbidden (Rate Limit Exceeded)', { status: 403 });
      if (n === 2) return new Response('', { status: 429, headers: { 'retry-after': '3' } });
      return json({ id: 1, workflow_state: 'exporting' });
    });
    const exp = await new CanvasClient(BASE, staticToken('tok'), deps).getExport(9, 1);
    expect(exp.workflow_state).toBe('exporting');
    expect(n).toBe(3);
    expect(sleeps[1]).toBe(3000);

    const post = fakeHttp(() => new Response('boom', { status: 500 }));
    await expect(new CanvasClient(BASE, staticToken('tok'), post.deps).startExport(9)).rejects.toThrow(/HTTP 500/);
    expect(post.calls).toHaveLength(1);
  });

  it('does not retry a genuine 403', async () => {
    const { deps, calls } = fakeHttp(() => new Response('{"errors":[{"message":"user not authorized"}]}', { status: 403 }));
    await expect(new CanvasClient(BASE, staticToken('tok'), deps).getExport(9, 1)).rejects.toThrow(/HTTP 403/);
    expect(calls).toHaveLength(1);
  });

  it('lists distinct active teachers with login ids', async () => {
    const { deps, calls } = fakeHttp(() =>
      json([
        { user_id: 5, user: { id: 5, name: 'Ada', login_id: 'ada' } },
        { user_id: 5, user: { id: 5, name: 'Ada', login_id: 'ada' } },
        { user_id: 6, user: { id: 6, name: 'Bo' } },
      ]),
    );
    const t = await new CanvasClient(BASE, staticToken('tok'), deps).listTeachers(9);
    expect(t).toEqual([
      { userId: 5, name: 'Ada', loginId: 'ada' },
      { userId: 6, name: 'Bo', loginId: undefined },
    ]);
    const u = new URL(calls[0]!.url);
    expect(u.searchParams.getAll('type[]')).toEqual(['TeacherEnrollment']);
    expect(u.searchParams.getAll('state[]')).toEqual(['active']);
  });

  it('follows the download redirect without sending the token off-origin', async () => {
    const { deps, calls } = fakeHttp((r) =>
      r.url.startsWith(BASE)
        ? new Response(null, { status: 302, headers: { location: 'https://bucket.s3.amazonaws.com/export.imscc?X-Amz-Signature=abc' } })
        : new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-length': '3' } }),
    );
    const dl = await new CanvasClient(BASE, staticToken('tok'), deps).openDownload(`${BASE}/files/1/download?download_frd=1`);
    expect(dl.size).toBe(3);
    expect(new Uint8Array(await new Response(dl.body).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer tok');
    expect(calls[1]!.url).toContain('s3.amazonaws.com');
    expect(calls[1]!.headers.get('authorization')).toBeNull();
  });

  it('sends no token at all when the download URL carries a verifier', async () => {
    const { deps, calls } = fakeHttp(() => new Response(new Uint8Array([1])));
    await new CanvasClient(BASE, staticToken('tok'), deps).openDownload(`${BASE}/files/1/download?download_frd=1&verifier=abc`);
    expect(calls[0]!.headers.get('authorization')).toBeNull();
  });

  it('refreshes OAuth access tokens and caches them until near expiry', async () => {
    let now = 0;
    const { deps, calls } = fakeHttp((r) =>
      r.url.endsWith('/login/oauth2/token') ? json({ access_token: `at${calls.length}`, expires_in: 3600 }) : json({ id: 1, workflow_state: 'exported' }),
    );
    const oauth = new CanvasOAuth(BASE, { clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt' }, deps, () => now);
    const client = new CanvasClient(BASE, oauth.token, deps);
    await client.getExport(9, 1);
    await client.getExport(9, 1);
    expect(calls.filter((c) => c.url.endsWith('/login/oauth2/token'))).toHaveLength(1);
    const form = new URLSearchParams(new TextDecoder().decode(calls[0]!.body));
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(calls[1]!.headers.get('authorization')).toBe('Bearer at1');
    now = 3600 * 1000;
    await client.getExport(9, 1);
    expect(calls.filter((c) => c.url.endsWith('/login/oauth2/token'))).toHaveLength(2);
  });

  it('refuses a redirect to plain HTTP', async () => {
    const { deps } = fakeHttp(() => new Response(null, { status: 302, headers: { location: 'http://insecure.example.com/x' } }));
    await expect(new CanvasClient(BASE, staticToken('tok'), deps).openDownload(`${BASE}/files/1/download`)).rejects.toThrow(/non-HTTPS/);
  });
});
