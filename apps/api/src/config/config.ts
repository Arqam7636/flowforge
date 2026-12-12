import { z } from 'zod';

/**
 * Development-only secrets published in .env.example and compose.yaml. They are fine on a laptop
 * and catastrophic anywhere else, so production/demo startup rejects them explicitly.
 */
export const KNOWN_DEV_SECRETS = new Set([
  // compose.yaml / .env.example development values
  'flowforge-development-session-secret-not-for-production',
  'Zmxvd2ZvcmdlLWRldi1rZXktZG8tbm90LXVzZSEhISE=',
  // test-suite values
  'test-session-secret-0123456789abcdefghijklmnop',
  'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
]);

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const duration = z.coerce.number().int().positive();

const EnvSchema = z.object({
  FLOWFORGE_ENV: z.enum(['development', 'test', 'production', 'demo']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(9464),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  REDIS_URL: z.string().min(1),
  PUBLIC_BASE_URL: z.url().default('http://localhost:8080'),
  CORS_ALLOWED_ORIGINS: z.string().default(''),
  TRUST_PROXY: bool.default(false),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_IDLE_TIMEOUT_SECONDS: duration.default(12 * 3600),
  SESSION_ABSOLUTE_TIMEOUT_SECONDS: duration.default(7 * 24 * 3600),
  FLOWFORGE_ENCRYPTION_KEYS: z.string().min(1),
  FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  SMTP_URL: z.string().optional(),
  SMTP_FROM: z.string().default('FlowForge <no-reply@flowforge.local>'),
  ARGON2_MEMORY_KIB: z.coerce.number().int().min(19456).default(19456),
  ARGON2_ITERATIONS: z.coerce.number().int().min(2).default(2),
  ARGON2_PARALLELISM: z.coerce.number().int().min(1).default(1),
  RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_AUTH_PER_15_MIN: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_WEBHOOK_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_EXECUTIONS_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  WORKFLOW_MAX_NODES: z.coerce.number().int().min(2).max(500).default(100),
  WORKFLOW_MAX_EDGES: z.coerce.number().int().min(1).max(1000).default(200),
  EXECUTION_MAX_INPUT_BYTES: z.coerce.number().int().min(1024).max(1048576).default(262144),
  EXECUTION_MAX_QUEUE_WAIT_SECONDS: duration.default(3600),
  SSE_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(1000),
  SSE_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().min(1).default(20),
  SSE_MAX_LIFETIME_SECONDS: duration.default(1800),
  SSE_HEARTBEAT_SECONDS: duration.default(15),
  SSE_SESSION_RECHECK_SECONDS: duration.default(60),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_SERVICE_NAME: z.string().default('flowforge-api'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  FLOWFORGE_SEED_DEMO: bool.default(false),
  DEMO_MAX_CONCURRENT_EXECUTIONS: z.coerce.number().int().min(1).max(100).default(2),
  DEMO_MAX_EXECUTIONS_PER_HOUR: z.coerce.number().int().min(1).default(30),
  DEMO_ACCOUNT_TTL_HOURS: z.coerce.number().int().min(1).default(24),
  DEMO_SHOWCASE_WORKSPACE_SLUG: z.string().default('showcase'),
});

export type Env = z.infer<typeof EnvSchema>;

export interface KeyringEntry {
  id: string;
  key: Buffer;
}

export interface AppConfig extends Env {
  production: boolean;
  /** Public portfolio demo: guest isolation, quotas and side-effect restrictions (§20). */
  demo: boolean;
  corsOrigins: string[];
  allowedOrigins: string[];
  keyring: KeyringEntry[];
  cookieName: string;
  secureCookies: boolean;
}

export class ConfigError extends Error {}

export function parseKeyring(raw: string): KeyringEntry[] {
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':');
      if (idx <= 0)
        throw new ConfigError('FLOWFORGE_ENCRYPTION_KEYS entries must be keyId:base64key');
      const id = entry.slice(0, idx);
      const b64 = entry.slice(idx + 1);
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id))
        throw new ConfigError(`invalid encryption key id "${id}"`);
      const key = Buffer.from(b64, 'base64');
      if (key.length !== 32)
        throw new ConfigError(`encryption key "${id}" must decode to exactly 32 bytes`);
      return { id, key, b64 };
    });
  if (entries.length === 0) throw new ConfigError('FLOWFORGE_ENCRYPTION_KEYS is empty');
  if (new Set(entries.map((e) => e.id)).size !== entries.length)
    throw new ConfigError('duplicate encryption key ids');
  return entries.map(({ id, key }) => ({ id, key }));
}

/** Parses and validates configuration. Throws ConfigError with every problem listed. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  // Compose passes unset optional variables as empty strings; treat those as absent.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, v]) => v !== undefined && v !== ''),
  );
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new ConfigError(
      'Invalid configuration:\n' +
        parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'),
    );
  }
  const env = parsed.data;
  const keyring = parseKeyring(env.FLOWFORGE_ENCRYPTION_KEYS);
  if (!keyring.some((k) => k.id === env.FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID)) {
    throw new ConfigError(
      'FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID is not present in FLOWFORGE_ENCRYPTION_KEYS',
    );
  }
  const corsOrigins = env.CORS_ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const production = env.FLOWFORGE_ENV === 'production' || env.FLOWFORGE_ENV === 'demo';

  const problems: string[] = [];
  if (corsOrigins.includes('*'))
    problems.push('CORS_ALLOWED_ORIGINS must not contain "*" (credentials are used)');
  if (production) {
    if (KNOWN_DEV_SECRETS.has(env.SESSION_SECRET))
      problems.push('SESSION_SECRET is a published development value');
    if (new Set(env.SESSION_SECRET).size < 10)
      problems.push('SESSION_SECRET has too little entropy');
    for (const entry of env.FLOWFORGE_ENCRYPTION_KEYS.split(',')) {
      const b64 = entry.slice(entry.indexOf(':') + 1).trim();
      if (KNOWN_DEV_SECRETS.has(b64))
        problems.push('FLOWFORGE_ENCRYPTION_KEYS contains a published development key');
    }
    for (const k of keyring) {
      if (new Set(k.key).size < 8) problems.push(`encryption key "${k.id}" is not random`);
    }
    if (!env.PUBLIC_BASE_URL.startsWith('https://'))
      problems.push('PUBLIC_BASE_URL must use https in production');
    if (!env.SMTP_URL) problems.push('SMTP_URL is required in production');
    if (env.FLOWFORGE_SEED_DEMO && env.FLOWFORGE_ENV === 'production') {
      problems.push('FLOWFORGE_SEED_DEMO must not be enabled in production');
    }
  }
  if (problems.length > 0)
    throw new ConfigError('Unsafe configuration:\n' + problems.map((p) => `  ${p}`).join('\n'));

  const publicOrigin = new URL(env.PUBLIC_BASE_URL).origin;
  return {
    ...env,
    production,
    demo: env.FLOWFORGE_ENV === 'demo',
    corsOrigins,
    allowedOrigins: [publicOrigin, ...corsOrigins.map((o) => new URL(o).origin)],
    keyring,
    secureCookies: production,
    // The __Host- prefix forces Secure, Path=/ and no Domain attribute in browsers.
    cookieName: production ? '__Host-ff_session' : 'ff_session',
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
