# FlowForge

**A self-hostable workflow orchestration platform:** draw a workflow, publish an immutable
version, run it reliably on a distributed Go execution engine, and see exactly what happened,
live.

FlowForge sits between ad-hoc automation scripts and heavyweight enterprise workflow engines. It
pairs a visual DAG builder with a durable engine: PostgreSQL is the source of truth, Redis Streams
is the transport, and a transactional outbox, fenced task leases and state-based reconciliation
keep executions correct when processes crash, messages are lost or workers stall.

![Workflow editor](docs/images/editor.png)

> **Status:** a locally verified release candidate, not a deployed or audited production system.
> Every claim below links to the test or document that backs it. See
> [`docs/verification/REPORT.md`](docs/verification/REPORT.md) for what was executed, how, and
> with what results. "FlowForge" is a provisional name ([ADR-0015](docs/adr/0015-project-naming.md)).

## Contents

[Features](#features) · [Quickstart](#quickstart) · [Architecture](#architecture) ·
[Technology](#technology-stack) · [Example](#example-workflow) · [Guarantees](#execution-guarantees) ·
[Security](#security) · [Testing](#testing-and-verification) · [Performance](#performance) ·
[Deployment](#deployment) · [Limitations](#known-limitations) · [Contributing](#contributing) ·
[License](#license)

## Features

- **Visual builder** (React Flow). It has a node palette, typed handles, connection rules, undo/redo,
  copy/paste, a command palette, per-node configuration forms, live validation, debounced
  autosave with revision-conflict resolution, and version history with restore.
- **Ten node types:**
  - triggers: manual, signed webhook, cron schedule with an IANA timezone;
  - HTTP Request behind an SSRF-safe client;
  - Condition, Transform (declarative mappings), Delay (durable), Merge (an all-resolved join),
    Log, and Email.
- **Durable execution:**
  - parallel branches, with conditional skipping that cannot deadlock a merge;
  - retries with exponential backoff, jitter and `Retry-After`;
  - node and workflow timeouts, and cancellation;
  - delays and retries that survive restarts;
  - an `OUTCOME_UNKNOWN` state for ambiguous side effects.
- **Live monitoring:** Server-Sent Events backed by a persisted event log, with replay on
  reconnect. The execution graph, timeline and per-attempt inspection all show the exact
  immutable version that ran.
- **Workspaces and RBAC:** owner, admin, developer and viewer roles, invitations, ownership
  transfer and an audit log. The server enforces isolation on every route.
- **Credentials:** encrypted with AES-256-GCM, with associated data binding each value to its
  workspace and record. Secrets are write-only in the UI and API and never appear in outputs or
  logs.
- **Operations:**
  - Prometheus metrics, six provisioned Grafana dashboards and seven example alerts;
  - OpenTelemetry traces propagated through the outbox and queue;
  - structured JSON logs;
  - health checks, backup and restore scripts, and production configuration validation.
- **Documented public API:** REST under `/api/v1`, an OpenAPI 3.1 spec generated from the same
  Zod contracts the server validates with ([`docs/api/openapi.json`](docs/api/openapi.json)),
  and a generated typed client.

| Overview                              | Live execution                               | Failure inspection                                    |
| ------------------------------------- | -------------------------------------------- | ----------------------------------------------------- |
| ![Overview](docs/images/overview.png) | ![Execution](docs/images/execution-dark.png) | ![Failed execution](docs/images/execution-failed.png) |

_Screenshots come from the running stack with real persisted executions. They are captured by
[`tests/e2e/screenshots/capture.spec.ts`](tests/e2e/screenshots/capture.spec.ts)._

## Quickstart

Requirements: Docker with Compose v2, plus Node.js 24 and Go 1.27 if you develop outside
containers. No paid services are needed.

```bash
git clone <your-fork-url> flowforge && cd flowforge
make up      # builds and starts everything (migrations run once in a dedicated job)
make seed    # demo accounts + example workflows (development only)
```

Open **http://localhost:8080** and sign in as `developer@flowforge.local` with the password
`flowforge-dev-password`. These development accounts exist only when seeding is explicitly
enabled; production refuses to seed. Other local URLs:

| Service                                                                   | URL                                           |
| ------------------------------------------------------------------------- | --------------------------------------------- |
| Web app + API (`/api/v1`)                                                 | http://localhost:8080                         |
| Mailpit (development email sink: password reset, invitations, email node) | http://localhost:8025                         |
| Prometheus / Grafana (`make up-observability`)                            | http://localhost:9095 / http://localhost:3001 |

All ports bind to `127.0.0.1`. PostgreSQL and Redis aren't reachable from other machines. Run
`make help` for every command. [CONTRIBUTING.md](CONTRIBUTING.md) covers hot-reload development
(`make dev`), debugging and Windows (WSL2).

## Architecture

```mermaid
flowchart LR
    browser[Browser SPA] -->|REST + SSE| caddy[Caddy]
    caddy --> api[NestJS API<br/>auth · RBAC · workflows · executions · webhooks]
    api -->|tx: state + outbox| pg[(PostgreSQL<br/>source of truth)]
    orch[Go orchestrator<br/>outbox relay · DAG advance · timers · reconciler · scheduler] --> pg
    orch -->|XADD| redis[(Redis Streams)]
    redis -->|XREADGROUP| worker[Go workers ×N<br/>fenced leases · node handlers]
    redis --> orch
    worker -->|fenced result + outbox| pg
    worker -->|SSRF-safe HTTP / SMTP| ext[External services]
```

- The **API** never executes workflows. It records intent (execution rows, cancellation
  requests) in the same transaction as an outbox row.
- The **orchestrator** owns graph advancement. Every step locks the execution row and is a pure
  function of durable state, so duplicate messages are harmless.
- **Workers** claim a node by incrementing a fencing token. Every result write is conditional on
  that token, so a stale worker can't overwrite newer state.
- The **reconciler** regenerates lost work from PostgreSQL. Redis can lose every message without
  losing an execution, and the resilience suite proves this.

The full design is documented in:

- [Architecture overview and diagrams](docs/architecture/README.md)
- [Execution semantics (normative)](docs/architecture/execution-semantics.md)
- [Data model](docs/architecture/data-model.md)
- [16 ADRs](docs/adr/README.md)
- [Engineering deep dives](docs/deep-dives/README.md)

## Technology stack

| Layer            | Technology                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web              | React 19, TypeScript 6 (strict), Vite 8, React Router 8, @xyflow/react 13, TanStack Query 5, Zustand, Tailwind CSS 4, Radix primitives, React Hook Form + Zod, Recharts |
| Control plane    | Node.js 24 LTS, NestJS 12 on Fastify 5, Drizzle ORM, Zod contracts → OpenAPI 3.1, Argon2id, Pino, `@prometheus-io/client`, OpenTelemetry                                |
| Execution engine | Go 1.27, pgx + sqlc, go-redis (Streams), `log/slog`, Prometheus client, OpenTelemetry                                                                                   |
| Data             | PostgreSQL 18 (goose SQL migrations are the only schema authority), Redis 8.6                                                                                           |
| Infra            | Docker Compose, Caddy, Prometheus, Grafana, OpenTelemetry Collector, Mailpit (development)                                                                              |
| Quality          | Vitest, Playwright, Go test/race/fuzz, Testcontainers, k6, ESLint, Prettier, golangci-lint, gitleaks, Trivy, govulncheck, CodeQL                                        |

Versions were checked against the official registries on 2026-12-12 and pinned
([ADR-0016](docs/adr/0016-toolchain-versions.md)).

## Example workflow

Workflows are versioned JSON ([schema](packages/workflow-schema/schema/workflow.v1.schema.json)).
The editor writes this format; you can also import it:

```json
{
  "schemaVersion": 1,
  "nodes": [
    { "id": "trigger", "type": "manual_trigger", "typeVersion": 1, "config": {} },
    {
      "id": "fetch_customer",
      "type": "http_request",
      "typeVersion": 1,
      "config": {
        "method": "GET",
        "url": "http://fixtures:8085/customers/{{ $trigger.body.customerId }}"
      },
      "retryPolicy": { "maxAttempts": 3, "initialDelayMs": 500, "maxDelayMs": 5000 },
      "timeoutMs": 10000
    },
    {
      "id": "is_vip",
      "type": "condition",
      "typeVersion": 1,
      "config": {
        "condition": {
          "left": "{{ $nodes.fetch_customer.output.body.tier ?? \"standard\" }}",
          "op": "eq",
          "right": "premium"
        }
      }
    },
    {
      "id": "notify",
      "type": "log",
      "typeVersion": 1,
      "config": { "message": "VIP {{ $nodes.fetch_customer.output.body.email }}" }
    }
  ],
  "edges": [
    {
      "id": "e1",
      "source": "trigger",
      "target": "fetch_customer",
      "sourceHandle": "out",
      "targetHandle": "in"
    },
    {
      "id": "e2",
      "source": "fetch_customer",
      "target": "is_vip",
      "sourceHandle": "out",
      "targetHandle": "in"
    },
    {
      "id": "e3",
      "source": "is_vip",
      "target": "notify",
      "sourceHandle": "true",
      "targetHandle": "in"
    }
  ]
}
```

References such as `{{ $nodes.fetch_customer.output.body.email }}` belong to a small declarative
language. Nothing is ever `eval`'d ([expressions](docs/architecture/expressions.md),
[ADR-0013](docs/adr/0013-declarative-mapping-not-code.md)). Five importable demonstrations live in
[`examples/workflows`](examples/workflows): webhook processing, parallel aggregation, a scheduled
health check, failure and recovery, and a durable timer. All of them run against the bundled
deterministic fixture service, with no external credentials.

## Execution guarantees

| Guarantee                                              | Mechanism                                              | Verified by                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| An accepted execution is never lost                    | DB transaction + outbox; state-based reconciler        | resilience: `relay-crash-after-publish`, `redis-message-loss`, `orchestrator-stopped-mid-execution` |
| Duplicate messages don't duplicate state transitions   | conditional updates, unique keys, idempotent `advance` | resilience: `duplicate-messages`, `worker-crash-after-commit-before-ack`                            |
| A stale worker can't overwrite newer results           | fencing tokens + DB triggers                           | resilience: `stale-worker-fenced`; engine integration tests                                         |
| Crashed workers don't strand work                      | lease expiry recovery                                  | resilience: `worker-killed-mid-node`                                                                |
| Retries and delays survive restarts                    | `next_attempt_at` persisted; timer loop                | resilience: `restart-during-retry-wait`, `restart-during-delay`                                     |
| One execution per schedule occurrence                  | PK `(schedule_id, fire_at)`                            | resilience: `scheduler-dedupe-with-restarts` (2 schedulers + restart)                               |
| Ambiguous non-idempotent side effects are not repeated | `OUTCOME_UNKNOWN` instead of retry                     | resilience: `ambiguous-side-effect` (external counter stays at 1)                                   |

**Not guaranteed:** exactly-once _external_ side effects. Delivery is at-least-once. Idempotent
operations may run more than once; non-idempotent ones with ambiguous outcomes are surfaced for
an operator to decide ([deep dive](docs/deep-dives/03-exactly-once-is-a-myth.md),
[ADR-0006](docs/adr/0006-at-least-once-delivery.md)). Cancellation can't undo effects that
already happened.

## Security

- **Sessions:**
  - server-side sessions in HttpOnly SameSite cookies (`__Host-` prefixed and Secure in
    production);
  - Argon2id password hashing;
  - session rotation and revocation, plus CSRF synchronizer tokens and Origin checks;
  - rate-limited, enumeration-resistant login and password reset.
- **Tenant isolation:**
  - a central permission matrix enforced on every route;
  - non-members get 404 and under-privileged members get 403;
  - workspace-scoped queries plus composite foreign keys.
  - The RBAC suite iterates every route × role, and the isolation suite tries foreign ids for
    every resource type.
- **Code execution:** no user code runs anywhere. Outbound HTTP is checked at dial time against
  private, loopback, link-local and metadata ranges (including IPv4-mapped forms), with
  redirects off and size and time limits.
- **Webhooks:** HMAC-SHA256 over the raw body, a ±300 s timestamp window, and replay
  deduplication.
- **Secrets at rest:** AES-256-GCM with AAD binding and a versioned keyring with an online
  rotation procedure.
- **Startup checks:** production startup refuses development secrets, weak keys, http base URLs
  and demo seeding.
- **Supply chain:**
  - SHA-pinned CI actions and scanners run from pinned images;
  - pnpm audit, govulncheck, gitleaks, Trivy and CodeQL; SBOM and provenance generation are
    configured for releases.

Further reading:
[Threat model (STRIDE)](docs/security/threat-model.md) ·
[Credential encryption](docs/security/credential-encryption.md) ·
[Vulnerability policy](docs/security/vulnerability-policy.md) · [SECURITY.md](SECURITY.md).

FlowForge has **not** been independently audited.

## Testing and verification

```bash
make verify              # format, lint (ESLint + golangci-lint), typecheck, unit tests, go vet, -race, contract drift
make test-integration    # Go engine + API against real PostgreSQL/Redis (Testcontainers)
make test-e2e            # Playwright journeys on the compose stack
make test-resilience     # fault injection: kills, outages, message loss, stale workers, ...
make security-scan       # pnpm audit, govulncheck, gitleaks, Trivy
make benchmark           # Go benchmarks + k6 load scenarios
```

Latest recorded results ([full report](docs/verification/REPORT.md)):

| Suite                                                        | Result                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript unit (workflow-schema, contracts, API, web)       | 108 + 7 + 44 + 74 tests passed                                                                                                                          |
| Go unit (with `-race`) and fuzzing                           | all packages pass; template parser 1.5 M and validator 4.5 M fuzz executions in 30 s each (the validator fuzzer found and helped fix a determinism bug) |
| Engine integration (real PostgreSQL 18 + Redis 8.6, `-race`) | 31 test functions passed                                                                                                                                |
| API integration (Testcontainers)                             | 373 tests passed                                                                                                                                        |
| Playwright end-to-end                                        | 15/15 journeys passed in three full runs (commits listed in the report)                                                                                 |
| Resilience / fault injection                                 | 13/13 scenarios passed                                                                                                                                  |
| Security scans                                               | 0 findings after remediation (see report)                                                                                                               |
| Coverage                                                     | engine 83.5 % statements (core packages 81–91 %); API 94.8 % lines; workflow validator 93.8 %                                                           |

## Performance

Measured on an Apple M3 Pro laptop, with the whole stack in Docker Desktop and k6 driving the
public API. These figures are a baseline for that environment, not capacity guarantees. The
method, raw data and bottleneck analysis are in [docs/testing/performance.md](docs/testing/performance.md).

| Workload                                                                                       | Result                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **Target: 25 executions/s for 5 min** (1 worker)                                               | 7,501/7,501 accepted, **0 % errors**, creation **p95 6.9 ms** (target < 300 ms), all executions succeeded, end-to-end p95 16 ms |
| 100 executions/s for 1 min (2 workers)                                                         | 6,001/6,001 accepted, 0 % errors, creation p95 6.4 ms, all succeeded, end-to-end p95 17 ms                                      |
| Signed webhooks, 25/s                                                                          | 1,501 accepted, ingress p95 6.9 ms, all executions succeeded                                                                    |
| Worker scaling: 40/s of worker-bound work (3 × 200 ms calls per execution, 8 slots per worker) | 1 worker drains 131 s after load stops · 2 workers 33 s · **4 workers keep up** (end-to-end p95 0.57 s)                         |
| Peak resources at 25/s                                                                         | API 21 % of a core / 231 MiB · PostgreSQL 25 % / 157 MiB · worker 7 % / 18 MiB                                                  |

Reproduce with `bash tests/load/benchmark-suite.sh`.

## Deployment

The reference production deployment is a single Linux host:
[`compose.production.yaml`](compose.production.yaml). It runs Caddy with automatic HTTPS, an
internal-only database network, images pinned by digest, resource limits, a one-shot migration
job, and two orchestrators plus N workers. Managed PostgreSQL and Redis over TLS are supported
through configuration.

```bash
cp .env.production.example .env.production   # fill in secrets (openssl rand …)
bash scripts/validate-production-config.sh
docker compose -f compose.production.yaml --env-file .env.production up -d --wait
```

The operations guides cover [deployment](docs/operations/deployment.md),
[configuration](docs/operations/configuration.md), [backup and restore](docs/operations/backup-restore.md)
(a tested drill), [upgrades and rollback](docs/operations/upgrades.md),
[scaling](docs/operations/scaling.md), [observability](docs/operations/observability.md),
[troubleshooting](docs/operations/troubleshooting.md) and a restricted
[public demo mode](docs/operations/demo-mode.md). This deployment is **not highly available**
([ADR-0014](docs/adr/0014-single-host-deployment-baseline.md)).

## Known limitations

- Single-host baseline; no HA, and no Kubernetes manifests. Single-primary PostgreSQL bounds
  write throughput.
- Exactly-once external side effects aren't possible in general. `OUTCOME_UNKNOWN` needs an
  operator to re-run; v1 has no "mark resolved" action.
- No loops, error branches, sub-workflows or dynamic graph changes. Only Merge nodes accept
  multiple inputs.
- No SSO or MFA. Credentials are decrypted in API and worker memory; there's no KMS or HSM
  integration.
- On spring-forward days, schedule times that don't exist are skipped. Missed runs follow a
  bounded policy: skip, or catch up once.
- Expression numbers are IEEE-754 doubles, so integers above 2^53 lose precision.
- Keyboard users can't create edges in the editor. No automated accessibility audit (axe) has
  been run yet.
- The CI workflows are committed but haven't run on GitHub yet; the results above are local runs.

The complete, honest status lives in [PROJECT_STATUS.md](PROJECT_STATUS.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md): setup, conventions, adding a
node type, writing migrations, running tests and opening PRs. Report vulnerabilities privately
([SECURITY.md](SECURITY.md)). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

This repository was built with substantial assistance from an AI coding agent (Claude) working
under the maintainer's direction. All results quoted here come from commands that were actually
run, as recorded in the verification report.

## License

[Apache License 2.0](LICENSE).
