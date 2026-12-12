# Control plane (apps/api): implementation and verification notes

Author: API work stream. Every result below was produced by running the commands shown on
2026-12-12: macOS on an Apple M3 Pro, Node 24.24.0, pnpm 10.34.10, Docker 27.4.0.

## What was built

- **NestJS 12 + Fastify 5.12.8 control plane, TypeScript 6.0.3.**
  - It is an **ES module**, not CommonJS as originally briefed, because NestJS 12 ships ESM-only
    (`"type": "module"`).
  - Decorator metadata works under `tsc` (`experimentalDecorators` + `emitDecoratorMetadata`)
    and, in Vitest, through `unplugin-swc`.
- **Routes:**
  - All 56 operations in `packages/contracts/src/routes.ts` are implemented.
  - Inputs are validated and responses serialized with the contract Zod schemas
    (`@Endpoint`, `@Input`, `ContractSerializerInterceptor`).
  - The OpenAPI document is served at `/api/v1/openapi.json`.
- **Auth:**
  - Argon2id, server-side sessions (SHA-256 token hashes), idle and absolute expiry, rotation,
    session list/revoke, password change and reset.
  - Session-bound HMAC CSRF tokens plus Origin/Referer checks.
  - Redis rate limits: global, auth per IP and per email, webhook, invitations, execution
    creation.
  - Enumeration-resistant login and reset.
- **Authorization:**
  - One global guard applies the contract `permission` and the central matrix.
  - Non-members get 404, members without permission get 403.
  - The role-escalation rules come from `assignableRoles`.
  - Ownership transfer runs in a single transaction.
- **Workflows:**
  - Search with escaped ILIKE, archive/restore, duplicate.
  - Import/export; export strips `credentialId` into `requiredCredentials`.
  - Drafts use optimistic concurrency (`409 draft-revision-conflict` with `currentRevision`).
  - Validation and publishing:
    - Publish locks the workflow row and versions are gap-free.
    - Each version stores a canonical-JSON SHA-256 hash.
    - Publishing upserts the schedule (`next_fire_at NULL`, `config_version+1`) or deletes it.
    - It also creates or disables the webhook endpoint; the secret is shown once.
  - Version history; restoring a version creates a new draft revision.
- **Executions:**
  - Creation writes the execution, event seq 1 and the `execution.start` outbox row (with
    traceparent) in one transaction.
  - `Idempotency-Key` handling: advisory transaction lock, SHA-256 fingerprint,
    `409 idempotency-key-reuse` when the request differs.
  - Listing has filters and keyset cursors; detail includes the immutable version.
  - Node and attempt data: outputs are visible only with `executions.read_payloads`, and large
    outputs are truncated to a 64 KiB preview.
  - Events are paginated; cancel follows execution-semantics §2/§4; re-run is supported.
  - After commit, the execution id is published on Redis `ff:execution-events`.
- **SSE:**
  - Durable replay from Last-Event-ID or `?after=`, then live wake-ups from one shared Redis
    subscriber with a 2 s DB poll fallback.
  - Heartbeats, bounded lifetime, periodic session recheck.
  - Per-user and global caps (429); slow clients are dropped above 1 MiB of buffered data.
  - `reset` for cursors outside retained history, `end` after the terminal event.
- **Webhook ingress:**
  - Raw-body HMAC with constant-time compare and ±300 s tolerance.
  - Every authentication failure returns the same generic 401.
  - Replay and idempotency deduplication via `webhook_deliveries`.
  - Size limit, JSON check after authentication, per-endpoint and per-IP limits.
  - Only an allowlist of headers is exposed to the workflow.
- **Credentials:**
  - AES-256-GCM with associated data `flowforge.credential.v1|ws|id|type|version`.
  - Replacing the secret bumps the version.
  - Revocation destroys the secret by resealing a tombstone.
  - Usage counts; plaintext is never returned.
  - `cli/reencrypt-credentials` supports key rotation.
- **Other endpoints:** schedules (enable/disable resets planning), webhook management with
  rotation, the cursor-paginated audit log, the node registry with JSON Schemas, and overview
  stats (`percentile_cont`, zero-filled `generate_series` buckets).
- **Demo mode** (`FLOWFORGE_ENV=demo`):
  - Guest workspaces are `is_demo` with concurrency 2, and guests get a viewer seat in the
    showcase.
  - `demo-restricted` covers workspaces, invitations, credentials and limits (403) and
    webhook/email publishing (422).
  - Hourly quota (429 `quota-exceeded`) and the `X-FlowForge-Mode` header.
  - `cli/demo-cleanup` removes expired guests.
- **Operations:**
  - RFC 9457 problem filter, request ids, nestjs-pino with a minimal request serializer and
    redaction.
  - Helmet, explicit CORS, `/healthz` and `/readyz`.
  - Prometheus (`@prometheus-io/client`, the official replacement for the deprecated
    `prom-client`) on the internal `METRICS_PORT`.
  - OpenTelemetry via `--import ./dist/instrumentation.js`; it is off when the endpoint is unset.
  - Graceful shutdown closes SSE streams, the pool and Redis.
- **Seed:** `cli/seed` is idempotent. Development gets 4 role accounts in "Acme Demo"; demo gets
  a showcase with webhook/email examples left unpublished. It imports and publishes the 5
  examples and starts one execution of each manual example.
- **Examples:** `examples/workflows/` (01–05) (master prompt §23), all calling
  `http://fixtures:8085` and validated by a unit test.
- **Docs:** `apps/api/README.md` (every env var), `docs/api/webhooks.md` (bash/openssl, Node and
  Go signing examples; the Node one is unit-tested against the shared fixtures),
  `docs/security/authentication.md`.

## Verification (executed)

| Command                                                                                                                                   | Result                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm exec eslint apps/api --max-warnings 0`                                                                                              | pass                                                                                                                                                 |
| `pnpm --filter @flowforge/api typecheck` / `build`                                                                                        | pass                                                                                                                                                 |
| `pnpm exec prettier --check` (apps/api, examples, docs/api)                                                                               | pass                                                                                                                                                 |
| `pnpm --filter @flowforge/api exec vitest run` (unit + integration, real postgres:18.7-alpine and redis:8.6.10-alpine via Testcontainers) | **13 files, 373 tests passed, 0 failed**                                                                                                             |
| `vitest run --coverage` (373 tests at the time of measurement)                                                                            | all files 93.3% statements / 83.8% branches; `src/auth` 93.9% / 86.3%; `src/common` 93.1% / 85.5%; `src/config` 98.5% / 100%                         |
| `docker build -f apps/api/Dockerfile .`                                                                                                   | pass, 376 MB image, runs as uid 1000 (`node`)                                                                                                        |
| Container smoke test                                                                                                                      | `/readyz` ready; `node dist/cli/seed.js` run twice (second run: 0 created); login as `owner@flowforge.local`; OTel loader boots with an endpoint set |
| Production rejection                                                                                                                      | container with `FLOWFORGE_ENV=production` and dev secrets exits **78**, listing every unsafe setting                                                 |

Integration coverage includes:

- Auth journeys, session revocation and expiry, password change and reset, CSRF and
  Origin enforcement, rate limits (auth, global, webhook, execution creation),
  enumeration uniformity.
- A **generated RBAC matrix** (every workspace route × 4 roles = 184 cases) plus 401 for every
  protected route.
- **Tenant isolation:** every workspace route with foreign ids, both via the foreign workspace
  path and via the attacker's own path.
- Draft conflicts (including 4 concurrent writers → exactly one 200), concurrent publish
  (gap-free versions), version immutability (DB trigger), running executions pinned to their
  version.
- Idempotency replay, mismatch and a burst of 5 concurrent requests → 1 execution.
- Webhook tamper, wrong secret, stale or future timestamps, malformed header, replay, burst,
  oversize, invalid JSON after authentication, disabled endpoint, rotation, trigger removed.
- Credentials encrypted at rest and bound by associated data, with a canary secret absent from
  every response, every captured log line (`LOG_LEVEL=trace`) and the audit metadata.
- SQL-injection strings, stored XSS returned verbatim with `nosniff` and CSP
  `default-src 'none'`, 413/415/400 handling, prototype-pollution rejection.
- SSE replay, live delivery, heartbeat, end, resume, reset (ahead and behind), auth, close on
  session revocation, per-user cap.
- Stats against seeded rows, demo restrictions, demo cleanup safety, seed guard rails, and the
  Drizzle ↔ migrations schema drift check across all 25 tables.

Measured Argon2id time at the defaults (m=19456 KiB, t=2, p=1): 11.5 ms per hash on the
M3 Pro, 17.7 ms in the container.

## Decisions

- **Registration enumeration:** an existing email returns `409 email-unavailable`; login and
  reset are uniform. The rationale is in `docs/security/authentication.md`.
- **Rate limiters fail open** when Redis is down (documented in the same file).
- **SSE connection caps** are per replica (in-process counters), not cluster-wide.
- **Revocation destroys the secret.** Revoking a credential reseals `{"revoked":true}` under a
  new version, so the old secret cannot be recovered.
- **Webhook trigger removed:** the endpoint is disabled (secret kept). **Schedule trigger
  removed:** the schedule row is deleted.
- **Manual runs ignore the trigger type:** running a published version manually always uses
  `trigger_type='manual'` with input `{"body": input}`. A re-run copies the original
  `trigger_input` verbatim, with `trigger_type='manual'` and `rerun_of_execution_id` set.
- **Execution creation limits:** the per-workspace rate and the demo quota are both checked
  before idempotency lookup, so replays also count against them.

## Integration notes for the main agent

- Ports: HTTP `3000`, metrics `9464` (internal only). Health: `GET /healthz`, `GET /readyz`
  (root, unauthenticated).
- Start command: `node --enable-source-maps --import ./dist/instrumentation.js dist/main.js`
  (the image's CMD).
- Seed: `docker compose run --rm api node dist/cli/seed.js`. Demo cleanup:
  `node dist/cli/demo-cleanup.js` (package script `demo:cleanup`). The image sets
  `FLOWFORGE_EXAMPLES_DIR=/app/examples/workflows`.
- Env names match the compose conventions you sent, and the compose dev secrets are in the
  production rejection list. Two additions:
  - New optional variables: `SSE_SESSION_RECHECK_SECONDS`, `DEMO_*`,
    `FLOWFORGE_SEED_RUN_EXAMPLES`, `FLOWFORGE_EXAMPLES_DIR`.
  - `FLOWFORGE_ENV=demo` gets production-level config validation: https `PUBLIC_BASE_URL`,
    `SMTP_URL` set, non-dev secrets.
- The SPA must:
  - send `X-CSRF-Token` (from `/auth/me` `csrfToken`) on unsafe requests;
  - send `Idempotency-Key` on runs if it wants retries to be safe;
  - expect `X-FlowForge-Mode: demo|standard` on every response;
  - handle SSE event names from `SSE_EVENTS`: `execution-event` (with `id` = seq), `heartbeat`,
    `reset` (reload snapshot, then reconnect from the new `lastEventSeq`), `end`.
- Engine expectations:
  - Execution error JSON should carry `{code, message, nodeId?}`; node attempt errors likewise.
  - The API assumes HTTP node output `{status, headers, body}` and delay output `{delayedMs}`
    (used by the example workflows).
- **Root file touched:** `pnpm-lock.yaml`, by adding `@opentelemetry/instrumentation@0.302.0`
  to apps/api.
- **Contracts:** unchanged — no contract bugs were found. `docs/api/openapi.json` and the client
  were not regenerated.

## Known gaps

- `RATE_LIMIT_*` counters use fixed windows, not sliding ones.
- SSE caps are per replica.
- Trace context is injected into outbox payloads only when tracing is enabled.
- OTel tracing was boot-tested but not verified end-to-end against a collector from this
  work stream.
- Coverage thresholds are reported, not yet enforced in `vitest.config.ts`.
- Not exercised here: the email delivery path through real SMTP (Mailpit) and the
  credential-reencrypt CLI against rotated keys. Rotation is covered by the keyring unit tests.
