// Configuration from environment variables. On Cloud Run, secrets arrive as
// Secret Manager references resolved by the platform (see terraform/); locally, from the
// shell environment. Values are validated here and never logged.

export class ConfigError extends Error {}

export type CanvasAuthConfig =
  | { kind: 'oauth'; clientId: string; clientSecret: string; refreshToken: string }
  | { kind: 'static'; token: string };

export interface CanvasConfig {
  /** e.g. https://canvas.example.edu (origin only). */
  baseUrl: string;
  auth: CanvasAuthConfig;
  accountId: string;
  /** Canvas enrollment term ids (numeric or "sis_term_id:..."). */
  termIds: string[];
}

/**
 * How the service authenticates to Drive:
 * - refresh-token: the robot Workspace user's OAuth refresh token (a stored secret).
 * - service-account: the runtime service account's own short-lived tokens; no
 *   Google secret at all, if that account can manage the Shared Drives (see README).
 */
export type GoogleAuthConfig = { kind: 'refresh-token'; clientId: string; clientSecret: string; refreshToken: string } | { kind: 'service-account' };

export interface GoogleConfig {
  /** Institution Workspace domain; sharing is only ever granted inside it. */
  domain: string;
  auth: GoogleAuthConfig;
  drivePrefix: string;
  notifyInstructors: boolean;
}

export interface PipelineConfig {
  /** Exports kept per course folder. */
  retention: number;
  pollInitialDelaySec: number;
  pollMaxDelaySec: number;
  /** Give up on an export that hasn't finished after this long. */
  exportTimeoutSec: number;
  /** Courses started per minute by the scheduler (spreads load on Canvas). */
  startsPerMinute: number;
  /** Also store a gradebook CSV next to each export (student records; off by default). */
  grades: boolean;
  /** Lease on a transfer/grades step; must exceed the request timeout. */
  leaseSec: number;
}

/** Where this service runs and how it reaches its own queues and database. */
export interface GcpConfig {
  project: string;
  location: string;
  startQueue: string;
  workQueue: string;
  /** https origin of this Cloud Run service (task target). */
  serviceUrl: string;
  invokerServiceAccount: string;
  /** Custom OIDC audience configured on the Cloud Run service. */
  audience: string;
  /** Must equal the queues' retry_config.max_attempts (Terraform sets both). */
  taskMaxAttempts: number;
  dispatchDeadlineSec: number;
  firestoreDatabase: string;
  port: number;
}

type Env = Record<string, string | undefined>;

function required(env: Env, names: string[]): Record<string, string> {
  const missing = names.filter((n) => !env[n]?.trim());
  if (missing.length) throw new ConfigError(`Missing required setting(s): ${missing.join(', ')}`);
  return Object.fromEntries(names.map((n) => [n, env[n]!.trim()]));
}

function int(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function bool(env: Env, name: string, def: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return def;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new ConfigError(`${name} must be true or false`);
}

function canvasAuth(env: Env): CanvasAuthConfig {
  // Preferred: developer key with enforced scopes + refresh token. Fallback: a static token.
  if (env.CANVAS_REFRESH_TOKEN?.trim()) {
    const v = required(env, ['CANVAS_CLIENT_ID', 'CANVAS_CLIENT_SECRET', 'CANVAS_REFRESH_TOKEN']);
    return { kind: 'oauth', clientId: v.CANVAS_CLIENT_ID!, clientSecret: v.CANVAS_CLIENT_SECRET!, refreshToken: v.CANVAS_REFRESH_TOKEN! };
  }
  if (env.CANVAS_TOKEN?.trim()) return { kind: 'static', token: env.CANVAS_TOKEN.trim() };
  throw new ConfigError('Missing Canvas credentials: set CANVAS_CLIENT_ID/CANVAS_CLIENT_SECRET/CANVAS_REFRESH_TOKEN (recommended) or CANVAS_TOKEN');
}

export function loadCanvasConfig(env: Env = process.env): CanvasConfig {
  const v = required(env, ['CANVAS_BASE_URL']);
  let url: URL;
  try {
    url = new URL(v.CANVAS_BASE_URL!);
  } catch {
    throw new ConfigError('CANVAS_BASE_URL is not a valid URL');
  }
  // The token is sent to this origin; refuse anything but HTTPS (localhost allowed for tests).
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new ConfigError('CANVAS_BASE_URL must use https');
  const termIds = (env.CANVAS_TERM_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const t of termIds) {
    if (!/^(\d+|sis_term_id:[\w.\-:]+)$/.test(t)) throw new ConfigError(`Invalid term id in CANVAS_TERM_IDS: ${JSON.stringify(t)}`);
  }
  const accountId = env.CANVAS_ACCOUNT_ID?.trim() || '1';
  if (!/^\d+$/.test(accountId)) throw new ConfigError('CANVAS_ACCOUNT_ID must be numeric');
  return { baseUrl: url.origin, auth: canvasAuth(env), accountId, termIds };
}

export function loadGoogleConfig(env: Env = process.env): GoogleConfig {
  const mode = env.GOOGLE_AUTH_MODE?.trim() || 'refresh-token';
  if (mode !== 'refresh-token' && mode !== 'service-account') throw new ConfigError('GOOGLE_AUTH_MODE must be refresh-token or service-account');
  const v = required(env, mode === 'refresh-token' ? ['GOOGLE_DOMAIN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'] : ['GOOGLE_DOMAIN']);
  const domain = v.GOOGLE_DOMAIN!.toLowerCase();
  if (!/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) throw new ConfigError('GOOGLE_DOMAIN is not a valid domain');
  return {
    domain,
    auth:
      mode === 'refresh-token'
        ? { kind: 'refresh-token', clientId: v.GOOGLE_CLIENT_ID!, clientSecret: v.GOOGLE_CLIENT_SECRET!, refreshToken: v.GOOGLE_REFRESH_TOKEN! }
        : { kind: 'service-account' },
    drivePrefix: env.DRIVE_NAME_PREFIX?.trim() || 'Canvas Backups',
    notifyInstructors: env.NOTIFY_INSTRUCTORS === 'true',
  };
}

export function loadPipelineConfig(env: Env = process.env): PipelineConfig {
  return {
    retention: int(env, 'RETENTION_COUNT', 4, 1, 52),
    pollInitialDelaySec: int(env, 'POLL_INITIAL_DELAY_SEC', 120, 5, 3600),
    pollMaxDelaySec: int(env, 'POLL_MAX_DELAY_SEC', 1800, 30, 6 * 3600),
    exportTimeoutSec: int(env, 'EXPORT_TIMEOUT_SEC', 6 * 3600, 600, 48 * 3600),
    startsPerMinute: int(env, 'STARTS_PER_MINUTE', 10, 1, 600),
    grades: bool(env, 'GRADES_ENABLED', false),
    leaseSec: int(env, 'LEASE_SEC', 2100, 60, 6 * 3600),
  };
}

export function loadGcpConfig(env: Env = process.env): GcpConfig {
  const v = required(env, ['GCP_PROJECT', 'GCP_LOCATION', 'TASKS_START_QUEUE', 'TASKS_WORK_QUEUE', 'SERVICE_URL', 'TASKS_INVOKER_SA', 'TASKS_AUDIENCE']);
  const check = (name: string, re: RegExp) => {
    if (!re.test(v[name]!)) throw new ConfigError(`${name} is not valid`);
    return v[name]!;
  };
  let url: URL;
  try {
    url = new URL(v.SERVICE_URL!);
  } catch {
    throw new ConfigError('SERVICE_URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new ConfigError('SERVICE_URL must use https');
  return {
    project: check('GCP_PROJECT', /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    location: check('GCP_LOCATION', /^[a-z]+-[a-z]+\d+$/),
    startQueue: check('TASKS_START_QUEUE', /^[A-Za-z0-9-]{1,100}$/),
    workQueue: check('TASKS_WORK_QUEUE', /^[A-Za-z0-9-]{1,100}$/),
    serviceUrl: url.origin,
    invokerServiceAccount: check('TASKS_INVOKER_SA', /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/),
    audience: check('TASKS_AUDIENCE', /^[\w.:/-]{1,200}$/),
    taskMaxAttempts: int(env, 'TASK_MAX_ATTEMPTS', 8, 1, 100),
    dispatchDeadlineSec: int(env, 'TASK_DISPATCH_DEADLINE_SEC', 1800, 15, 1800),
    firestoreDatabase: env.FIRESTORE_DATABASE?.trim() || '(default)',
    port: int(env, 'PORT', 8080, 1, 65535),
  };
}
