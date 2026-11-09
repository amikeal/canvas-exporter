// Minimal Canvas REST client for the endpoints the exporter needs.
//
// The Canvas token is only ever sent to the configured Canvas origin: pagination
// links and download redirects to any other origin are refused or followed
// without the Authorization header.

import type { CanvasAuthConfig } from './config.js';
import { expectOk, fetchWithRetry, HttpError, safeUrl, type HttpDeps } from './http.js';

export interface CanvasCourse {
  id: number;
  name: string;
  course_code: string;
  workflow_state?: string;
  term?: { id: number; name: string };
}

export interface ContentExport {
  id: number;
  workflow_state: 'created' | 'exporting' | 'exported' | 'failed' | (string & {});
  created_at?: string;
  progress_url?: string;
  attachment?: { url: string; size?: number; filename?: string };
}

export interface Teacher {
  userId: number;
  name: string;
  loginId?: string;
  /**
   * Every one of the teacher's enrollments is limited to their own sections, so
   * Canvas would not show them the whole roster. Unknown is treated as limited.
   */
  sectionLimited: boolean;
}

/** Totals from the Enrollments API (whole course, not a grading period). */
export interface EnrollmentGrades {
  current_score?: number | null;
  unposted_current_score?: number | null;
  final_score?: number | null;
  unposted_final_score?: number | null;
  current_grade?: string | null;
  unposted_current_grade?: string | null;
  final_grade?: string | null;
  unposted_final_grade?: string | null;
}

export interface GradebookAssignment {
  id: number;
  name: string;
  pointsPossible?: number | null;
  gradingType?: string;
}

export interface GradebookStudent {
  userId: number;
  sortableName: string;
  sisUserId?: string;
  loginId?: string;
  sections: string[];
  grades: EnrollmentGrades;
}

export interface GradebookSubmission {
  assignmentId: number;
  userId: number;
  score?: number | null;
  grade?: string | null;
  excused?: boolean;
}

export interface GradebookData {
  /** In gradebook order: assignment group position, then assignment position. */
  assignments: GradebookAssignment[];
  /** Active students, sorted by sortable name. */
  students: GradebookStudent[];
  submissions: GradebookSubmission[];
}

export interface Download {
  body: ReadableStream<Uint8Array>;
  size?: number;
}

/** The surface the pipeline depends on (implemented by CanvasClient; faked in tests). */
export interface CanvasApi {
  listCourses(accountId: string, termId: string): AsyncIterable<CanvasCourse>;
  getCourse(courseId: number): Promise<CanvasCourse>;
  startExport(courseId: number): Promise<ContentExport>;
  getExport(courseId: number, exportId: number): Promise<ContentExport>;
  listTeachers(courseId: number): Promise<Teacher[]>;
  openDownload(url: string): Promise<Download>;
  getGradebook(courseId: number): Promise<GradebookData>;
}

/** Submission types Canvas leaves out of the gradebook (GradeCalculator#gradable_assignments). */
const NOT_GRADEBOOK = new Set(['not_graded', 'wiki_page']);

const MAX_REDIRECTS = 5;

export type TokenProvider = () => Promise<string>;

/** A fixed access token (manually generated; fine for testing, not recommended in production). */
export const staticToken =
  (token: string): TokenProvider =>
  async () =>
    token;

/**
 * OAuth2 refresh-token flow against Canvas, for tokens issued through a developer
 * key with enforced scopes (they expire after ~1 h).
 */
export class CanvasOAuth {
  private cached?: { token: string; expires: number };

  constructor(
    private readonly baseUrl: string,
    private readonly creds: { clientId: string; clientSecret: string; refreshToken: string },
    private readonly http: HttpDeps,
    private readonly now: () => number = Date.now,
  ) {}

  readonly token: TokenProvider = async () => {
    if (this.cached && this.cached.expires - 60_000 > this.now()) return this.cached.token;
    const url = `${new URL(this.baseUrl).origin}/login/oauth2/token`;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
      refresh_token: this.creds.refreshToken,
    });
    const res = await fetchWithRetry(this.http, url, { method: 'POST', body }, { idempotent: true });
    if (!res.ok) throw new Error(`Canvas token refresh failed (HTTP ${res.status})`);
    const json = (await res.json()) as { access_token: string; expires_in?: number };
    this.cached = { token: json.access_token, expires: this.now() + (json.expires_in ?? 3600) * 1000 };
    return json.access_token;
  };
}

export function canvasTokenProvider(baseUrl: string, auth: CanvasAuthConfig, http: HttpDeps): TokenProvider {
  return auth.kind === 'oauth' ? new CanvasOAuth(baseUrl, auth, http).token : staticToken(auth.token);
}

export class CanvasClient implements CanvasApi {
  private readonly origin: string;

  constructor(
    baseUrl: string,
    private readonly token: TokenProvider,
    private readonly http: HttpDeps,
  ) {
    this.origin = new URL(baseUrl).origin;
  }

  private async headers(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json' };
  }

  private url(path: string, query?: URLSearchParams): string {
    return `${this.origin}${path}${query && [...query].length ? `?${query}` : ''}`;
  }

  private async getJson<T>(url: string): Promise<{ data: T; next?: string }> {
    const res = await expectOk(await fetchWithRetry(this.http, url, { headers: await this.headers() }), url);
    return { data: (await res.json()) as T, next: nextLink(res.headers.get('link'), this.origin) };
  }

  private async *paginate<T>(url: string): AsyncGenerator<T> {
    let next: string | undefined = url;
    while (next) {
      const page: { data: T[]; next?: string } = await this.getJson<T[]>(next);
      yield* page.data;
      next = page.next;
    }
  }

  listCourses(accountId: string, termId: string): AsyncIterable<CanvasCourse> {
    const q = new URLSearchParams({ enrollment_term_id: termId, published: 'true', per_page: '100' });
    q.append('state[]', 'available');
    q.append('include[]', 'term');
    return this.paginate<CanvasCourse>(this.url(`/api/v1/accounts/${encodeURIComponent(accountId)}/courses`, q));
  }

  async getCourse(courseId: number): Promise<CanvasCourse> {
    const q = new URLSearchParams();
    q.append('include[]', 'term');
    return (await this.getJson<CanvasCourse>(this.url(`/api/v1/courses/${courseId}`, q))).data;
  }

  async startExport(courseId: number): Promise<ContentExport> {
    const url = this.url(`/api/v1/courses/${courseId}/content_exports`);
    const body = new URLSearchParams({ export_type: 'common_cartridge', skip_notifications: 'true' });
    // Not idempotent: a 5xx might still have created an export. Throttling is safe to retry.
    const res = await fetchWithRetry(this.http, url, { method: 'POST', headers: await this.headers(), body }, { idempotent: false });
    return (await (await expectOk(res, url)).json()) as ContentExport;
  }

  async getExport(courseId: number, exportId: number): Promise<ContentExport> {
    return (await this.getJson<ContentExport>(this.url(`/api/v1/courses/${courseId}/content_exports/${exportId}`))).data;
  }

  async listTeachers(courseId: number): Promise<Teacher[]> {
    const q = new URLSearchParams({ per_page: '100' });
    q.append('type[]', 'TeacherEnrollment');
    q.append('state[]', 'active');
    const seen = new Map<number, Teacher>();
    type Enrollment = {
      user_id: number;
      limit_privileges_to_course_section?: boolean;
      user?: { id: number; name?: string; sortable_name?: string; login_id?: string };
    };
    for await (const e of this.paginate<Enrollment>(this.url(`/api/v1/courses/${courseId}/enrollments`, q))) {
      const id = e.user?.id ?? e.user_id;
      // One enrollment per section; any unrestricted one gives course-wide visibility.
      const limited = e.limit_privileges_to_course_section !== false;
      const t = seen.get(id);
      if (t) t.sectionLimited &&= limited;
      else seen.set(id, { userId: id, name: e.user?.name ?? `User ${id}`, loginId: e.user?.login_id, sectionLimited: limited });
    }
    return [...seen.values()];
  }

  /** Everything needed to rebuild Canvas's gradebook CSV, from documented read-only endpoints. */
  async getGradebook(courseId: number): Promise<GradebookData> {
    const base = `/api/v1/courses/${courseId}`;
    const page = (extra: Record<string, string | string[]>) => {
      const q = new URLSearchParams({ per_page: '100' });
      for (const [k, v] of Object.entries(extra)) for (const x of [v].flat()) q.append(k, x);
      return q;
    };

    type Group = {
      position?: number;
      assignments?: { id: number; name: string; points_possible?: number | null; grading_type?: string; position?: number; published?: boolean; submission_types?: string[] }[];
    };
    const ordered: (GradebookAssignment & { g: number; p: number })[] = [];
    for await (const g of this.paginate<Group>(this.url(`${base}/assignment_groups`, page({ 'include[]': 'assignments', 'exclude_response_fields[]': 'description' })))) {
      for (const a of g.assignments ?? []) {
        if (a.published === false || a.submission_types?.some((t) => NOT_GRADEBOOK.has(t))) continue;
        ordered.push({ id: a.id, name: a.name, pointsPossible: a.points_possible, gradingType: a.grading_type, g: g.position ?? 0, p: a.position ?? 0 });
      }
    }
    ordered.sort((a, b) => a.g - b.g || a.p - b.p || a.id - b.id);
    const assignments = ordered.map(({ g: _g, p: _p, ...a }) => a);

    const sectionNames = new Map<number, string>();
    for await (const s of this.paginate<{ id: number; name: string }>(this.url(`${base}/sections`, page({})))) sectionNames.set(s.id, s.name);

    type Enrollment = {
      user_id: number;
      course_section_id?: number;
      grades?: EnrollmentGrades;
      user?: { id: number; name?: string; sortable_name?: string; sis_user_id?: string | null; login_id?: string | null };
    };
    const students = new Map<number, GradebookStudent>();
    for await (const e of this.paginate<Enrollment>(this.url(`${base}/enrollments`, page({ 'type[]': 'StudentEnrollment', 'state[]': 'active' })))) {
      const id = e.user?.id ?? e.user_id;
      let s = students.get(id);
      if (!s) {
        s = {
          userId: id,
          sortableName: e.user?.sortable_name ?? e.user?.name ?? `User ${id}`,
          sisUserId: e.user?.sis_user_id ?? undefined,
          loginId: e.user?.login_id ?? undefined,
          sections: [],
          grades: e.grades ?? {},
        };
        students.set(id, s);
      }
      const section = e.course_section_id !== undefined ? sectionNames.get(e.course_section_id) : undefined;
      if (section && !s.sections.includes(section)) s.sections.push(section);
    }

    type Submission = { assignment_id: number; user_id: number; score?: number | null; grade?: string | null; excused?: boolean | null };
    const submissions: GradebookSubmission[] = [];
    for await (const s of this.paginate<Submission>(this.url(`${base}/students/submissions`, page({ 'student_ids[]': 'all', enrollment_state: 'active' })))) {
      submissions.push({ assignmentId: s.assignment_id, userId: s.user_id, score: s.score, grade: s.grade, excused: s.excused === true });
    }

    const sorted = [...students.values()].sort((a, b) => a.sortableName.toLowerCase().localeCompare(b.sortableName.toLowerCase()) || a.userId - b.userId);
    for (const s of sorted) s.sections.sort();
    return { assignments, students: sorted, submissions };
  }

  /**
   * Open the export file. Canvas answers with a redirect to signed storage
   * (S3 / inst-fs); redirects are followed by hand so the bearer token is only
   * attached while still on the Canvas origin, and only over HTTPS.
   */
  async openDownload(url: string): Promise<Download> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = new URL(current);
      if (u.protocol !== 'https:' && u.hostname !== 'localhost') throw new Error(`Refusing non-HTTPS download URL ${safeUrl(current)}`);
      // Export URLs carry a one-time `verifier`, which authorizes the download by itself;
      // the token is only attached on the Canvas origin when there is no verifier.
      const sendToken = u.origin === this.origin && !u.searchParams.has('verifier');
      const res = await fetchWithRetry(this.http, current, { headers: sendToken ? await this.headers() : {}, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!loc) throw new HttpError(res.status, current, 'redirect without Location');
        current = new URL(loc, current).toString();
        continue;
      }
      await expectOk(res, current);
      if (!res.body) throw new Error('Empty download body');
      const len = Number(res.headers.get('content-length'));
      return { body: res.body as ReadableStream<Uint8Array>, size: Number.isFinite(len) && len > 0 ? len : undefined };
    }
    throw new Error(`Too many redirects downloading ${safeUrl(url)}`);
  }
}

/** Parse an RFC 8288 Link header for rel="next", only accepting links on our origin. */
export function nextLink(header: string | null, origin: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(',')) {
    const m = /<([^>]+)>\s*;\s*(.*)/.exec(part.trim());
    if (!m || !/\brel="?next"?/.test(m[2]!)) continue;
    const next = new URL(m[1]!, origin);
    if (next.origin !== origin) throw new Error(`Refusing pagination link to another origin: ${next.origin}`);
    return next.toString();
  }
  return undefined;
}
