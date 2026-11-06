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
}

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
    type Enrollment = { user_id: number; user?: { id: number; name?: string; sortable_name?: string; login_id?: string } };
    for await (const e of this.paginate<Enrollment>(this.url(`/api/v1/courses/${courseId}/enrollments`, q))) {
      const id = e.user?.id ?? e.user_id;
      if (!seen.has(id)) seen.set(id, { userId: id, name: e.user?.name ?? `User ${id}`, loginId: e.user?.login_id });
    }
    return [...seen.values()];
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
