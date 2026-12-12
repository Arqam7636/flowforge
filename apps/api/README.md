# @flowforge/api — control plane

NestJS 12 on Fastify 5, TypeScript 6 (ES modules), PostgreSQL via Drizzle ORM (hand-written
mirror of `database/migrations`, verified by a drift test), Redis via ioredis.

Every route is declared once in `packages/contracts/src/routes.ts`. `@Endpoint(route)` binds a
controller method to that contract (method, path, success status). `@Input()` validates
params/query/body with the contract's Zod schemas. A global interceptor serializes responses
through the contract schema, which strips unknown keys. A global guard enforces authentication,
CSRF and the central permission matrix.

## Layout

```
src/
  app.factory.ts        Fastify/Nest bootstrap (plugins, JSON parser, health, OpenAPI, metrics hooks)
  main.ts               process entry (config validation → exit 78 on unsafe config)
  instrumentation.ts    OpenTelemetry (loaded with --import; enabled when OTEL_EXPORTER_OTLP_ENDPOINT is set)
  config/               zod-validated environment + production safety checks
  auth/                 sessions, Argon2id, rate limiter, global AuthGuard (authn, CSRF, RBAC)
  workspaces/           workspaces, members, roles, ownership transfer, invitations
  workflows/            drafts (optimistic concurrency), validation, publish, versions, import/export
  executions/           execution creation (transactional outbox), history, cancel/rerun, SSE, stats
  credentials/          AES-256-GCM credential storage (write-only secrets)
  resources/            schedules, webhook management, audit log, node registry
  webhooks/             signed webhook ingress, encrypted webhook secrets
  common/               contract decorators, problem details, crypto, cursors, audit
  db/                   Drizzle schema mirror + pool
  cli/                  seed, demo-cleanup, reencrypt-credentials
test/unit, test/integration (Testcontainers: postgres:18.7-alpine, redis:8.6.10-alpine)
```

## Commands

```bash
pnpm --filter @flowforge/api build             # tsc → dist/
pnpm --filter @flowforge/api typecheck
pnpm --filter @flowforge/api test              # unit tests
pnpm --filter @flowforge/api test:integration  # needs Docker
pnpm --filter @flowforge/api test:coverage     # both projects with v8 coverage
node dist/cli/seed.js                          # FLOWFORGE_ENV=development|demo + FLOWFORGE_SEED_DEMO=true
node dist/cli/demo-cleanup.js                  # FLOWFORGE_ENV=demo only
node dist/cli/reencrypt-credentials.js         # after rotating FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID
docker build -f apps/api/Dockerfile -t flowforge-api .   # from the repository root
```

Start: `node --import ./dist/instrumentation.js dist/main.js`. HTTP on `PORT` (3000) and
Prometheus metrics on a separate internal listener `METRICS_PORT` (9464, `/metrics`).
`GET /healthz` is liveness (checks no dependencies). `GET /readyz` checks PostgreSQL and Redis.
`GET /api/v1/openapi.json` serves the OpenAPI 3.1 document.

## Environment variables

Empty values count as unset. `production` and `demo` are both treated as production for the
safety checks.

| Variable                                                         | Default                                                            | Meaning                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `FLOWFORGE_ENV`                                                  | `development`                                                      | `development`, `test`, `production` or `demo` (public portfolio demo)                      |
| `PORT` / `HOST`                                                  | `3000` / `0.0.0.0`                                                 | HTTP listener                                                                              |
| `METRICS_PORT`                                                   | `9464`                                                             | Internal Prometheus listener (`0` disables it)                                             |
| `DATABASE_URL`                                                   | — (required)                                                       | PostgreSQL connection string (use `sslmode=verify-full` for remote databases)              |
| `DATABASE_POOL_MAX`                                              | `20`                                                               | pg pool size                                                                               |
| `REDIS_URL`                                                      | — (required)                                                       | Redis URL (`rediss://` for TLS)                                                            |
| `PUBLIC_BASE_URL`                                                | `http://localhost:8080`                                            | Public origin; used for links, webhook URLs and Origin checks. Must be https in production |
| `CORS_ALLOWED_ORIGINS`                                           | empty (same-origin only)                                           | Extra comma-separated origins allowed for credentialed CORS. `*` is rejected               |
| `TRUST_PROXY`                                                    | `false`                                                            | Trust `X-Forwarded-*` (set when behind Caddy)                                              |
| `SESSION_SECRET`                                                 | — (required, ≥ 32 chars)                                           | HMAC key for CSRF tokens. Production rejects published dev values and low-entropy strings  |
| `SESSION_IDLE_TIMEOUT_SECONDS`                                   | `43200` (12 h)                                                     | Sliding idle timeout                                                                       |
| `SESSION_ABSOLUTE_TIMEOUT_SECONDS`                               | `604800` (7 d)                                                     | Absolute session lifetime                                                                  |
| `FLOWFORGE_ENCRYPTION_KEYS`                                      | — (required)                                                       | `keyId:base64(32 bytes)[,…]` keyring (see docs/security/credential-encryption.md)          |
| `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID`                             | — (required)                                                       | Key used for new encryptions                                                               |
| `SMTP_URL`                                                       | unset                                                              | e.g. `smtp://mailpit:1025` in development; required in production                          |
| `SMTP_FROM`                                                      | `FlowForge <no-reply@flowforge.local>`                             | Sender for transactional email                                                             |
| `ARGON2_MEMORY_KIB` / `ARGON2_ITERATIONS` / `ARGON2_PARALLELISM` | `19456` / `2` / `1`                                                | Argon2id cost; lower values are rejected                                                   |
| `RATE_LIMIT_GLOBAL_PER_MINUTE`                                   | `600`                                                              | Per-IP limit across all routes (Redis-backed, shared by replicas)                          |
| `RATE_LIMIT_AUTH_PER_15_MIN`                                     | `20`                                                               | Per-IP auth attempts; per-email limit is half (min 5)                                      |
| `RATE_LIMIT_WEBHOOK_PER_MINUTE`                                  | `120`                                                              | Per webhook endpoint (per source IP: 2×)                                                   |
| `RATE_LIMIT_EXECUTIONS_PER_MINUTE`                               | `120`                                                              | Manual runs + re-runs created per workspace per minute (429 `rate-limited`)                |
| `WORKFLOW_MAX_NODES` / `WORKFLOW_MAX_EDGES`                      | `100` / `200`                                                      | Validation limits                                                                          |
| `EXECUTION_MAX_INPUT_BYTES`                                      | `262144`                                                           | Max manual input / webhook body                                                            |
| `EXECUTION_MAX_QUEUE_WAIT_SECONDS`                               | `3600`                                                             | `queue_expires_at` of new executions                                                       |
| `SSE_MAX_CONNECTIONS` / `SSE_MAX_CONNECTIONS_PER_USER`           | `1000` / `20`                                                      | Per-replica SSE caps (429 when exceeded)                                                   |
| `SSE_MAX_LIFETIME_SECONDS`                                       | `1800`                                                             | Streams are closed after this; EventSource resumes with Last-Event-ID                      |
| `SSE_HEARTBEAT_SECONDS`                                          | `15`                                                               | Heartbeat interval                                                                         |
| `SSE_SESSION_RECHECK_SECONDS`                                    | `60`                                                               | How often open streams re-validate their session                                           |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                    | unset                                                              | OTLP/HTTP base URL (e.g. `http://otel-collector:4318`); tracing is off when unset          |
| `OTEL_SERVICE_NAME`                                              | `flowforge-api`                                                    |                                                                                            |
| `LOG_LEVEL`                                                      | `info`                                                             | pino level                                                                                 |
| `FLOWFORGE_SEED_DEMO`                                            | `false`                                                            | Must be `true` for `cli/seed.js`. Rejected in production                                   |
| `FLOWFORGE_EXAMPLES_DIR`                                         | repo `examples/workflows` (`/app/examples/workflows` in the image) | Seed source                                                                                |
| `FLOWFORGE_SEED_RUN_EXAMPLES`                                    | `true`                                                             | Seed starts one execution of each manual example                                           |
| `DEMO_MAX_CONCURRENT_EXECUTIONS`                                 | `2`                                                                | Demo: guest workspace concurrency                                                          |
| `DEMO_MAX_EXECUTIONS_PER_HOUR`                                   | `30`                                                               | Demo: per-workspace hourly quota (429 `quota-exceeded`)                                    |
| `DEMO_ACCOUNT_TTL_HOURS`                                         | `24`                                                               | Demo: guest accounts older than this are removed by `demo:cleanup`                         |
| `DEMO_SHOWCASE_WORKSPACE_SLUG`                                   | `showcase`                                                         | Demo: shared read-only workspace guests join as viewers                                    |

## Development accounts

`cli/seed.js` (development) creates the workspace "Acme Demo" (`acme-demo`) with
`owner@`, `admin@`, `developer@` and `viewer@flowforge.local`, all using the password
`flowforge-dev-password`. It also imports and publishes `examples/workflows/*`. These accounts
are never created in production; demo mode creates only an unusable showcase owner.

## Public demo mode (`FLOWFORGE_ENV=demo`)

- Each registration gets an isolated workspace with `is_demo=true` and
  `max_concurrent_executions=DEMO_MAX_CONCURRENT_EXECUTIONS`, plus a viewer seat in the showcase.
- These actions return 403 `demo-restricted`: extra workspaces, invitations, credential
  create/update, and changing the execution limit.
- Publishing a workflow with `webhook_trigger` or `email_notification` returns 422 `demo-restricted`.
- Each workspace has an hourly execution quota (429 `quota-exceeded`).
- Every response carries `X-FlowForge-Mode: demo`; outside demo mode it is `standard`.
- `node dist/cli/demo-cleanup.js` deletes expired guests and their `is_demo` workspaces. It never
  touches non-demo workspaces and is idempotent.
