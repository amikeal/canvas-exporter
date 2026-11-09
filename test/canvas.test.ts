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
        { user_id: 5, limit_privileges_to_course_section: false, user: { id: 5, name: 'Ada', login_id: 'ada' } },
        { user_id: 5, limit_privileges_to_course_section: false, user: { id: 5, name: 'Ada', login_id: 'ada' } },
        { user_id: 6, limit_privileges_to_course_section: false, user: { id: 6, name: 'Bo' } },
      ]),
    );
    const t = await new CanvasClient(BASE, staticToken('tok'), deps).listTeachers(9);
    expect(t).toEqual([
      { userId: 5, name: 'Ada', loginId: 'ada', sectionLimited: false },
      { userId: 6, name: 'Bo', loginId: undefined, sectionLimited: false },
    ]);
    const u = new URL(calls[0]!.url);
    expect(u.searchParams.getAll('type[]')).toEqual(['TeacherEnrollment']);
    expect(u.searchParams.getAll('state[]')).toEqual(['active']);
  });

  it('marks a teacher section-limited only if every enrollment is limited (unknown counts as limited)', async () => {
    const { deps } = fakeHttp(() =>
      json([
        { user_id: 1, limit_privileges_to_course_section: true, user: { id: 1, name: 'Limited' } },
        { user_id: 2, limit_privileges_to_course_section: true, user: { id: 2, name: 'Mixed' } },
        { user_id: 2, limit_privileges_to_course_section: false, user: { id: 2, name: 'Mixed' } },
        { user_id: 3, user: { id: 3, name: 'Unknown' } },
      ]),
    );
    const t = await new CanvasClient(BASE, staticToken('tok'), deps).listTeachers(9);
    expect(t.map((x) => [x.name, x.sectionLimited])).toEqual([
      ['Limited', true],
      ['Mixed', false],
      ['Unknown', true],
    ]);
  });

  it('collects gradebook data from documented endpoints, in gradebook order', async () => {
    const { deps, calls } = fakeHttp((r) => {
      const path = new URL(r.url).pathname;
      if (path.endsWith('/assignment_groups'))
        return json([
          {
            position: 2,
            assignments: [
              { id: 30, name: 'Final', points_possible: 100, position: 1, published: true, submission_types: ['online_upload'] },
              { id: 31, name: 'Draft', points_possible: 10, position: 2, published: false, submission_types: ['online_upload'] },
            ],
          },
          {
            position: 1,
            assignments: [
              { id: 11, name: 'Quiz 2', points_possible: 5, position: 2, published: true, submission_types: ['online_quiz'] },
              { id: 10, name: 'Quiz 1', points_possible: 5, position: 1, published: true, submission_types: ['online_quiz'] },
              { id: 12, name: 'Attendance', position: 3, published: true, submission_types: ['not_graded'] },
              { id: 13, name: 'Page', position: 4, published: true, submission_types: ['wiki_page'] },
            ],
          },
        ]);
      if (path.endsWith('/sections')) return json([{ id: 1, name: 'B' }, { id: 2, name: 'A' }]);
      if (path.endsWith('/enrollments'))
        return json([
          { user_id: 8, course_section_id: 1, grades: { current_score: 90 }, user: { id: 8, sortable_name: 'Zed, Zoe', login_id: 'zz' } },
          { user_id: 7, course_section_id: 1, grades: { current_score: 80 }, user: { id: 7, sortable_name: 'Abel, Al', sis_user_id: 'S7', login_id: 'aa' } },
          { user_id: 7, course_section_id: 2, grades: { current_score: 80 }, user: { id: 7, sortable_name: 'Abel, Al', sis_user_id: 'S7', login_id: 'aa' } },
        ]);
      if (path.endsWith('/students/submissions')) return json([{ assignment_id: 10, user_id: 7, score: 4, grade: '4', excused: null, body: 'not kept' }]);
      return new Response('', { status: 404 });
    });
    const g = await new CanvasClient(BASE, staticToken('tok'), deps).getGradebook(9);
    expect(g.assignments.map((a) => a.id)).toEqual([10, 11, 30]);
    expect(g.students.map((s) => [s.userId, s.sections, s.sisUserId])).toEqual([
      [7, ['A', 'B'], 'S7'],
      [8, ['B'], undefined],
    ]);
    expect(g.submissions).toEqual([{ assignmentId: 10, userId: 7, score: 4, grade: '4', excused: false }]);

    const q = (p: string) => new URL(calls.find((c) => c.url.includes(p))!.url).searchParams;
    expect(q('/enrollments').getAll('type[]')).toEqual(['StudentEnrollment']);
    expect(q('/enrollments').getAll('state[]')).toEqual(['active']);
    expect(q('/students/submissions').getAll('student_ids[]')).toEqual(['all']);
    expect(q('/students/submissions').get('enrollment_state')).toBe('active');
    expect(q('/assignment_groups').getAll('include[]')).toEqual(['assignments']);
    // Read-only: every gradebook call is a GET.
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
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
