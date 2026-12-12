import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { Writable } from 'node:stream';
import pg from 'pg';
import { inject } from 'vitest';
import { createApp } from '../../src/app.factory.js';
import { loadConfig, type AppConfig } from '../../src/config/config.js';
import { MailService } from '../../src/mail/mail.service.js';

export const TEST_SESSION_SECRET = 'test-session-secret-0123456789abcdefghijklmnop';
export const TEST_KEY = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=';
export const PASSWORD = 'correct horse battery staple';
export const ORIGIN = 'http://localhost:8080';

export function testEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    FLOWFORGE_ENV: 'test',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    SESSION_SECRET: TEST_SESSION_SECRET,
    FLOWFORGE_ENCRYPTION_KEYS: `test:${TEST_KEY}`,
    FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID: 'test',
    PUBLIC_BASE_URL: ORIGIN,
    RATE_LIMIT_AUTH_PER_15_MIN: '100000',
    RATE_LIMIT_GLOBAL_PER_MINUTE: '100000',
    RATE_LIMIT_WEBHOOK_PER_MINUTE: '100000',
    RATE_LIMIT_EXECUTIONS_PER_MINUTE: '100000',
    METRICS_PORT: '0',
    ...overrides,
  };
}

export interface TestApp {
  app: NestFastifyApplication;
  fastify: FastifyInstance;
  config: AppConfig;
  mail: MailService;
  db: pg.Pool;
  logs: string[];
  close(): Promise<void>;
}

export async function startApp(
  overrides: Record<string, string> = {},
  options: { captureLogs?: boolean } = {},
): Promise<TestApp> {
  const config = loadConfig(testEnv(overrides));
  const logs: string[] = [];
  const logDestination = options.captureLogs
    ? new Writable({
        write(chunk: Buffer, _enc, cb) {
          logs.push(chunk.toString('utf8'));
          cb();
        },
      })
    : undefined;
  const app = await createApp(config, { logDestination });
  const db = new pg.Pool({ connectionString: config.DATABASE_URL, max: 4 });
  return {
    app,
    fastify: app.getHttpAdapter().getInstance() as unknown as FastifyInstance,
    config,
    mail: app.get(MailService),
    db,
    logs,
    async close() {
      await db.end();
      await app.close();
    },
  };
}

let counter = 0;
export const uniqueEmail = (prefix = 'user') =>
  `${prefix}.${Date.now().toString(36)}.${process.pid}.${counter++}@example.test`;

export interface Me {
  user: { id: string; email: string };
  workspaces: Array<{ id: string; role: string }>;
  csrfToken: string;
  session: { id: string };
}

/** A browser-like client: keeps the session cookie and sends the CSRF header on unsafe requests. */
export class Client {
  cookie: string | null = null;
  csrf: string | null = null;
  me: Me | null = null;
  ip = '127.0.0.1';

  constructor(readonly t: TestApp) {}

  get workspaceId(): string {
    return this.me!.workspaces[0]!.id;
  }

  async request(
    method: InjectOptions['method'],
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(String(method));
    const res = await this.t.fastify.inject({
      method,
      url,
      remoteAddress: this.ip,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(unsafe && this.csrf ? { 'x-csrf-token': this.csrf } : {}),
        ...headers,
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    const setCookie = res.cookies.find((c) => c.name === this.t.config.cookieName);
    if (setCookie) this.cookie = setCookie.value ? `${setCookie.name}=${setCookie.value}` : null;
    return res;
  }

  get = (url: string, headers?: Record<string, string>) =>
    this.request('GET', url, undefined, headers);
  post = (url: string, body: unknown = {}, headers?: Record<string, string>) =>
    this.request('POST', url, body, headers);
  put = (url: string, body: unknown, headers?: Record<string, string>) =>
    this.request('PUT', url, body, headers);
  patch = (url: string, body: unknown, headers?: Record<string, string>) =>
    this.request('PATCH', url, body, headers);
  delete = (url: string, headers?: Record<string, string>) =>
    this.request('DELETE', url, undefined, headers);

  private adopt(res: LightMyRequestResponse): Me {
    if (res.statusCode >= 300) throw new Error(`auth failed ${res.statusCode}: ${res.body}`);
    this.me = res.json() as Me;
    this.csrf = this.me.csrfToken;
    return this.me;
  }

  async register(
    email = uniqueEmail(),
    password = PASSWORD,
    displayName = 'Test User',
  ): Promise<Me> {
    return this.adopt(await this.post('/api/v1/auth/register', { email, password, displayName }));
  }

  async login(email: string, password = PASSWORD): Promise<Me> {
    return this.adopt(await this.post('/api/v1/auth/login', { email, password }));
  }

  async refreshMe(): Promise<Me> {
    return this.adopt(await this.get('/api/v1/auth/me'));
  }
}

export const MANUAL_LOG_DEFINITION = {
  schemaVersion: 1,
  nodes: [
    { id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} },
    {
      id: 'log',
      type: 'log',
      typeVersion: 1,
      config: { message: 'hello {{ $trigger.body.name ?? "world" }}' },
    },
  ],
  edges: [{ id: 'e1', source: 'trigger', target: 'log', sourceHandle: 'out', targetHandle: 'in' }],
};

export const WEBHOOK_DEFINITION = {
  schemaVersion: 1,
  nodes: [
    { id: 'hook', type: 'webhook_trigger', typeVersion: 1, config: {} },
    {
      id: 'log',
      type: 'log',
      typeVersion: 1,
      config: { message: 'got {{ $trigger.body.id ?? 0 }}' },
    },
  ],
  edges: [{ id: 'e1', source: 'hook', target: 'log', sourceHandle: 'out', targetHandle: 'in' }],
};

/** Creates a workflow with the given definition, publishes it and returns ids. */
export async function publishedWorkflow(
  c: Client,
  definition: unknown = MANUAL_LOG_DEFINITION,
  name = 'Test workflow',
) {
  const ws = c.workspaceId;
  const created = await c.post(`/api/v1/workspaces/${ws}/workflows`, { name });
  if (created.statusCode !== 201) throw new Error(`create failed: ${created.body}`);
  const wf = created.json() as { id: string; draft: { revision: number } };
  const saved = await c.put(`/api/v1/workspaces/${ws}/workflows/${wf.id}/draft`, {
    revision: wf.draft.revision,
    definition,
    presentation: {},
  });
  if (saved.statusCode !== 200) throw new Error(`save failed: ${saved.body}`);
  const rev = (saved.json() as { revision: number }).revision;
  const pub = await c.post(`/api/v1/workspaces/${ws}/workflows/${wf.id}/publish`, {
    revision: rev,
  });
  if (pub.statusCode !== 201) throw new Error(`publish failed: ${pub.body}`);
  return {
    workflowId: wf.id,
    revision: rev,
    publish: pub.json() as {
      version: { id: string; version: number };
      webhook: { id: string; url: string; secret: string } | null;
    },
  };
}
