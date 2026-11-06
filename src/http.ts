// Shared HTTP plumbing: injectable fetch/sleep (for tests), retries with
// exponential backoff + jitter, Retry-After support, and Canvas's throttling
// signal (403 "Rate Limit Exceeded" as well as 429).

export type Fetch = typeof fetch;
export type Sleep = (ms: number) => Promise<void>;

export interface HttpDeps {
  fetch: Fetch;
  sleep: Sleep;
  random: () => number;
}

export const defaultHttpDeps = (): HttpDeps => ({
  fetch: globalThis.fetch.bind(globalThis),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  random: Math.random,
});

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    // Only the path is reported; query strings can carry signed tokens.
    super(`HTTP ${status} from ${safeUrl(url)}${body ? `: ${body.slice(0, 300)}` : ''}`);
  }
}

export function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '<invalid url>';
  }
}

export interface RetryOptions {
  retries?: number;
  /** Retry 5xx/network errors. Off for non-idempotent requests. */
  idempotent?: boolean;
}

const THROTTLE_403 = /rate limit exceeded/i;

/**
 * fetch with retries. Throttling (429, Canvas's 403 rate-limit) is always
 * retried because the request was not processed; 5xx and network errors only
 * when `idempotent`. Returns the final non-retryable response unchanged.
 */
export async function fetchWithRetry(deps: HttpDeps, url: string, init: RequestInit, opts: RetryOptions = {}): Promise<Response> {
  const retries = opts.retries ?? 5;
  const idempotent = opts.idempotent ?? (init.method ?? 'GET') === 'GET';
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await deps.fetch(url, init);
    } catch (err) {
      if (!idempotent || attempt >= retries) throw err;
      await deps.sleep(backoff(deps, attempt));
      continue;
    }
    let throttled = res.status === 429;
    if (res.status === 403) {
      // Canvas signals throttling with 403 + this text; peek without consuming the original.
      const text = await res.clone().text();
      throttled = THROTTLE_403.test(text);
    }
    const retryable = throttled || (idempotent && res.status >= 500);
    if (!retryable || attempt >= retries) return res;
    await res.body?.cancel().catch(() => {});
    await deps.sleep(retryAfter(res) ?? backoff(deps, attempt));
  }
}

function backoff(deps: HttpDeps, attempt: number): number {
  const base = Math.min(60_000, 1000 * 2 ** attempt);
  return Math.round(base / 2 + deps.random() * (base / 2));
}

function retryAfter(res: Response): number | undefined {
  const h = res.headers.get('retry-after');
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.min(300_000, Math.max(0, secs * 1000));
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.min(300_000, Math.max(0, at - Date.now()));
}

export async function expectOk(res: Response, url: string): Promise<Response> {
  if (res.ok) return res;
  throw new HttpError(res.status, url, await res.text().catch(() => ''));
}
