// Configuration from environment variables. In Azure, secrets arrive as Key Vault
// references resolved by the platform (see infra/main.bicep); locally, from the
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

export interface GoogleConfig {
  /** Institution Workspace domain; sharing is only ever granted inside it. */
  domain: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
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
  const v = required(env, ['GOOGLE_DOMAIN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']);
  const domain = v.GOOGLE_DOMAIN!.toLowerCase();
  if (!/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) throw new ConfigError('GOOGLE_DOMAIN is not a valid domain');
  return {
    domain,
    clientId: v.GOOGLE_CLIENT_ID!,
    clientSecret: v.GOOGLE_CLIENT_SECRET!,
    refreshToken: v.GOOGLE_REFRESH_TOKEN!,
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
  };
}
