# Public demo mode

`FLOWFORGE_ENV=demo` is a restricted profile for a public portfolio instance. Anyone can register,
so the profile does three things:

- isolates every guest in a small sandbox workspace;
- removes the features that could cause side effects outside the host, such as email, webhooks,
  stored credentials and arbitrary outbound HTTP;
- bounds how much state guests can create.

Both the API and the engine read the same variable, and each enforces its own half. Everything
below is taken from the code paths cited. The relevant tests are
`apps/api/test/integration/demo.int.test.ts`, `services/engine/internal/config/config_test.go`
(`TestDemoForcesRestrictions`) and `services/engine/internal/itest/triggers_test.go` (`TestDemoDelayCap`).

## 1. What the API enforces

| Behaviour                                                                                                                                                                                                                                                                                                                                     | Where                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Demo counts as production for configuration safety. It rejects published dev secrets and low-entropy `SESSION_SECRET`/keys, and requires an `https://` `PUBLIC_BASE_URL` and an `SMTP_URL` (the API still sends account emails). It also sets `Secure` cookies named `__Host-ff_session` and HSTS.                                            | `loadConfig`, `apps/api/src/config/config.ts`; `app.factory.ts`              |
| Each registration creates a workspace with `is_demo=true` and `max_concurrent_executions = DEMO_MAX_CONCURRENT_EXECUTIONS` (default 2). The guest is also added as a `viewer` of the showcase workspace (`DEMO_SHOWCASE_WORKSPACE_SLUG`, default `showcase`), if that workspace exists.                                                       | `AuthService.register` → `WorkspacesService.createWithOwner`, `joinShowcase` |
| **403 `demo-restricted`** for creating more workspaces, invitations, creating or updating credentials, and changing `maxConcurrentExecutions`.                                                                                                                                                                                                | `workspaces.service.ts`, `credentials.service.ts`, `common/demo.ts`          |
| **422 `demo-restricted`** when publishing a workflow that contains `webhook_trigger` or `email_notification`.                                                                                                                                                                                                                                 | `WorkflowsService.publish`                                                   |
| **429 `quota-exceeded`** (`retryAfterSeconds: 600`) once a workspace has created `DEMO_MAX_EXECUTIONS_PER_HOUR` (default 30) executions in the last hour. The count is `SELECT count(*) FROM executions WHERE workspace_id = … AND created_at > now() - interval '1 hour'`, checked on manual runs and re-runs before the idempotency lookup. | `ExecutionsService.assertCreationAllowed`                                    |
| Every response carries the header `X-FlowForge-Mode: demo` (outside demo mode it is `standard`).                                                                                                                                                                                                                                              | `onSend` hook, `app.factory.ts`                                              |

Things the API does **not** restrict in demo mode (checked against the same files):

- Credential revocation.
- `schedule_trigger` workflows.
- HTTP Request nodes. These are restricted by the engine instead (§2).
- Registration has no CAPTCHA or email verification. `AuthService.register` is limited only by
  the per-IP auth rate limit (`limitAuth`, `RATE_LIMIT_AUTH_PER_15_MIN`).

### Seeding the showcase

`node dist/cli/seed.js` runs only when `FLOWFORGE_ENV` is `development` or `demo` **and**
`FLOWFORGE_SEED_DEMO=true`; otherwise it exits with code 2 (`seed` in `apps/api/src/cli/seed-lib.ts`).
In demo mode it does the following:

- Creates the system user `showcase@flowforge.local`. Its password is `randomToken(32)`, which is
  never printed, so nobody can sign in as that user.
- Creates the "FlowForge Showcase" workspace with `max_concurrent_executions = 4`. It is **not**
  `is_demo`, so cleanup never deletes it.
- Imports every file in `FLOWFORGE_EXAMPLES_DIR`. The API image sets this to
  `/app/examples/workflows` (`apps/api/Dockerfile`).
- Publishes and runs the examples that are allowed in demo mode. Examples containing a webhook
  trigger or an email node are imported but left unpublished.

The seed is idempotent. Re-runs skip existing users, workspaces and workflows. Note that the
examples call `http://fixtures:8085/...`. In demo mode they only work if a `fixtures` service exists
and is allowlisted (§4).

## 2. What the engine enforces

All of this happens in `config.Load` (`services/engine/internal/config/config.go`) and in
`app.EngineConfig`:

| Behaviour                                                                                                                                                                                                                                                                                                                                 | Code                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `HTTPAllowlistOnly = true`: only hosts listed in `ENGINE_HTTP_ALLOWED_HOSTS` are reachable. Every other host fails permanently with `destination-not-allowed` (`httpclient.Client.Do`/`dial`). Allowlisted hosts may resolve to private addresses. Link-local, metadata, multicast and unspecified ranges stay blocked (`alwaysBlocked`). | `config.Load`; `nodes/httpclient/client.go`                |
| `EmailDisabled = true`: email nodes fail permanently with `email-disabled` without connecting to SMTP.                                                                                                                                                                                                                                    | `nodes.Email.Execute`                                      |
| Delay nodes longer than `ENGINE_DEMO_MAX_DELAY` (default `5m`) move `READY → FAILED` with `delay-too-long` instead of occupying a timer. That fails the execution fast.                                                                                                                                                                   | `advance()` in `orchestration/advance.go` (`cfg.MaxDelay`) |
| JSON logs by default.                                                                                                                                                                                                                                                                                                                     | `config.Load`                                              |
| `ENGINE_FAULT_INJECTION` is refused.                                                                                                                                                                                                                                                                                                      | `config.Load`                                              |
| Production secret checks apply: published dev encryption keys and known dev passwords in `DATABASE_URL`/`REDIS_URL` are refused.                                                                                                                                                                                                          | `productionProblems`                                       |

**Retention is not forced.** Demo mode does not shorten execution history. Set
`ENGINE_RETENTION_HOURS` yourself; the engine README suggests `24`. It applies to terminal
executions and scheduled occurrences (`maintenance.RunRetention`). The development-host check on
`ENGINE_HTTP_ALLOWED_HOSTS`, which rejects `localhost` and `fixtures`, runs only when
`FLOWFORGE_ENV=production`, so a demo may allowlist `fixtures`.

## 3. Cleanup CLI

`apps/api/src/cli/demo-cleanup.ts` calls `runDemoCleanup` (`demo-cleanup-lib.ts`). It is a no-op
that only logs a message unless `FLOWFORGE_ENV=demo`.

```bash
node dist/cli/demo-cleanup.js                  # inside the API image
pnpm --filter @flowforge/api demo:cleanup      # from a checkout (after build)
```

The CLI works in batches of 500:

1. **Select guests to delete.** A user qualifies when all three hold:
   - `created_at` is older than `DEMO_ACCOUNT_TTL_HOURS` (default 24);
   - the user is a member of at least one `is_demo` workspace;
   - the user has no membership in any non-demo workspace, except a `viewer` seat in the showcase.

   The rows are locked with `FOR UPDATE OF u SKIP LOCKED`.

2. **Delete their sandboxes.** Every `is_demo` workspace whose members are all in the batch is
   deleted.
3. **Delete the users.** Foreign keys cascade to workflows, executions, sessions and memberships.

The CLI is idempotent and safe to run concurrently. The integration test "cleans up expired
guests and only demo data" verifies that recent guests, non-demo operators and the showcase
survive, and that a second run deletes nothing.

## 4. Deploying the demo

Start from [deployment.md](deployment.md). `compose.production.yaml` hard-codes
`FLOWFORGE_ENV: production` in the `x-common-env` anchor and `FLOWFORGE_SEED_DEMO: 'false'` on
`api`. YAML anchors are expanded inside that one file, so an override file cannot change the
anchor. It has to set the key on **each** service. Compose merges `environment` mappings key by
key, so the override's value wins.

Save the following, for example as `compose.demo.override.yaml`:

```yaml
# docker compose -f compose.production.yaml -f compose.demo.override.yaml --env-file .env.production up -d --wait
services:
  migrate:
    environment: { FLOWFORGE_ENV: demo }
  orchestrator:
    environment:
      FLOWFORGE_ENV: demo
      ENGINE_RETENTION_HOURS: '24'
      ENGINE_DEMO_MAX_DELAY: 5m
  worker:
    environment:
      FLOWFORGE_ENV: demo
      # Keep this minimal: the only hosts guests' HTTP nodes can reach.
      ENGINE_HTTP_ALLOWED_HOSTS: fixtures
  api:
    environment:
      FLOWFORGE_ENV: demo
      DEMO_MAX_CONCURRENT_EXECUTIONS: '2'
      DEMO_MAX_EXECUTIONS_PER_HOUR: '30'
      DEMO_ACCOUNT_TTL_HOURS: '24'
      DEMO_SHOWCASE_WORKSPACE_SLUG: showcase
      RATE_LIMIT_EXECUTIONS_PER_MINUTE: '20'
  # Deterministic target for the example workflows (test infrastructure from the engine image).
  fixtures:
    image: ${FLOWFORGE_ENGINE_IMAGE:?required}
    command: ['fixtures']
    restart: unless-stopped
    read_only: true
    security_opt: ['no-new-privileges:true']
    healthcheck:
      { test: ['CMD', 'fixtures', 'healthcheck'], interval: 10s, timeout: 3s, retries: 6 }
    networks: [backend]
```

Notes on the override:

- **SMTP variables.** The worker still requires `ENGINE_SMTP_HOST` and `ENGINE_SMTP_FROM` because
  of the `:?` checks in the base file. Email is disabled in demo mode, so placeholders work.
  The API still needs a real `SMTP_URL` for its own account emails.
- **Fixtures service.** `fixtures` sits only on the internal `backend` network and listens on
  `:8085` (`cmd/fixtures/main.go`). It is reachable only because it is allowlisted. Drop it, and
  the `fixtures` allowlist entry, if you do not seed the examples.

Seed once. The `-e` flag overrides the file's `'false'` for this one run only:

```bash
docker compose -f compose.production.yaml -f compose.demo.override.yaml --env-file .env.production \
  run --rm -e FLOWFORGE_SEED_DEMO=true api node dist/cli/seed.js
```

Schedule cleanup from the host's crontab, hourly:

```cron
17 * * * * cd /opt/flowforge && docker compose -f compose.production.yaml -f compose.demo.override.yaml --env-file .env.production run --rm api node dist/cli/demo-cleanup.js >> /var/log/flowforge-demo-cleanup.log 2>&1
```

## 5. Residual risks

- **Allowlisted hosts are fully exposed to guests.** Any guest can send GET/POST requests with
  arbitrary bodies to every allowlisted host, and the responses are stored as node output (up to
  `ENGINE_MAX_OUTPUT_BYTES`). Allowlist only hosts you control, and that tolerate abuse.
- **Schedules bypass the hourly quota.** `schedule_trigger` workflows are not blocked, and the
  scheduler (`scheduler.fireOne` → `Engine.CreateExecution`) does not check the demo quota. A
  guest can therefore create up to one execution per minute per schedule. The workspace's
  2-execution concurrency limit still applies, and cleanup removes the schedule with the
  workspace after the TTL. This is a code-reading finding, not covered by a test.
- **Cleanup does not undo in-flight work.** Cleanup deletes running executions by cascade. Work
  already sent to an allowlisted host is not undone. The engine treats the missing rows as
  obsolete (`ErrNotFound` handling in `HandleMessage` and `CompleteNode`).
- **Rate limits have limited scope.** Rate limits are per IP or per workspace, backed by Redis, and
  **fail open** when Redis is unavailable (`RateLimiterService`, `skipOnError: true`). There is no
  CAPTCHA or email verification, so a client with many IPs can create many sandboxes.
- **SSE caps are per replica.** `SSE_MAX_CONNECTIONS` and `SSE_MAX_CONNECTIONS_PER_USER` are
  in-process counters (`ExecutionStreamService`).
- **The showcase is readable by every guest.** It is visible to all guests as viewers. Viewers
  lack `executions.read_payloads` (`packages/contracts/src/permissions.ts`), so they see execution
  history but not node payloads. Keep secrets out of example inputs anyway.
- **One host.** All the usual single-host limitations apply (ADR-0014, [deployment.md](deployment.md)).
