# Deploying FlowForge (single host)

The reference production deployment is Docker Compose on one Linux host
([ADR-0014](../adr/0014-single-host-deployment-baseline.md)). Everything below refers to
[`compose.production.yaml`](../../compose.production.yaml) and
[`.env.production.example`](../../.env.production.example). Every variable is described in
[configuration.md](configuration.md).

## Topology

| Service        | Image / command                                                                                           | Networks            | Published ports        |
| -------------- | --------------------------------------------------------------------------------------------------------- | ------------------- | ---------------------- |
| `postgres`     | `postgres:18.7-alpine3.24`                                                                                | `backend`           | none                   |
| `redis`        | `redis:8.6.10-alpine`, AOF `everysec`, `--maxmemory 512mb --maxmemory-policy noeviction`, `--requirepass` | `backend`           | none                   |
| `migrate`      | engine image, `migrate up`, `restart: 'no'`                                                               | `backend`           | none                   |
| `orchestrator` | engine image, `orchestrator`, `deploy.replicas: 2`                                                        | `backend`           | none                   |
| `worker`       | engine image, `worker`, `replicas: ${WORKER_REPLICAS:-2}`                                                 | `backend`, `egress` | none                   |
| `api`          | API image (`node … dist/main.js`)                                                                         | `backend`, `egress` | none                   |
| `web`          | Caddy + SPA                                                                                               | `backend`, `egress` | `80`, `443`, `443/udp` |

`backend` is declared `internal: true`, so PostgreSQL and Redis cannot reach the outside world
and the outside world cannot reach them. Only workers (HTTP and email nodes), the API (account
email) and Caddy (ACME, client traffic) are attached to `egress`.

The `web` image ([`infrastructure/docker/web.Dockerfile`](../../infrastructure/docker/web.Dockerfile))
is Caddy 2.11.9 with the built SPA in `/srv/web` and
[`infrastructure/reverse-proxy/Caddyfile`](../../infrastructure/reverse-proxy/Caddyfile) copied to
`/etc/caddy/Caddyfile`. The Caddyfile listens on `{$FLOWFORGE_SITE_ADDRESS::8080}`. Compose sets
it to `FLOWFORGE_DOMAIN`, so Caddy serves that host name with automatic HTTPS. Caddy proxies
`/api/*` to `api:3000` with `flush_interval -1` and a 35 min read timeout (SSE), serves the SPA
for every other path, and sets CSP and related headers.

Application images are referenced **by digest**. The release workflow
([`.github/workflows/release.yml`](../../.github/workflows/release.yml)) publishes
`ghcr.io/<owner>/flowforge-{engine,api,web}` and lists the digests in the GitHub release notes.

## 1. Prepare the host

- A Linux host with Docker Engine and the Compose plugin, ports 80 and 443 reachable, and a DNS
  `A`/`AAAA` record for your domain pointing at it (Caddy needs this to obtain a certificate).
- A checkout or copy of `compose.production.yaml`, `.env.production.example` and `scripts/`.

## 2. Create `.env.production`

```bash
cp .env.production.example .env.production
chmod 600 .env.production
```

Generate secrets:

```bash
openssl rand -hex 32                 # POSTGRES_PASSWORD, REDIS_PASSWORD (hex: safe inside URLs)
openssl rand -base64 48              # SESSION_SECRET (≥ 32 chars, ≥ 10 distinct characters)
echo "k1:$(openssl rand -base64 32)" # FLOWFORGE_ENCRYPTION_KEYS entry (32 random bytes)
```

The example file suggests base64 passwords. A base64 value may contain `/`, `+` or `=`, which
must be percent-encoded inside `DATABASE_URL` / `REDIS_URL`. Hex avoids that problem.

Fill in:

| Variable                                                                      | Value                                                                                        |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `FLOWFORGE_DOMAIN`                                                            | public host name; becomes `PUBLIC_BASE_URL=https://<domain>` and Caddy's site address        |
| `FLOWFORGE_{ENGINE,API,WEB}_IMAGE`                                            | `ghcr.io/<owner>/flowforge-<name>@sha256:…` from the release notes                           |
| `POSTGRES_PASSWORD`, `DATABASE_URL`                                           | `postgres://flowforge:<pw>@postgres:5432/flowforge?sslmode=disable` (internal network)       |
| `REDIS_PASSWORD`, `REDIS_URL`                                                 | `redis://:<pw>@redis:6379/0`                                                                 |
| `SESSION_SECRET`                                                              | from above                                                                                   |
| `FLOWFORGE_ENCRYPTION_KEYS`, `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID`             | `k1:<base64>` and `k1`                                                                       |
| `SMTP_URL`, `SMTP_FROM`                                                       | account mail for the API (required in production by `loadConfig`)                            |
| `ENGINE_SMTP_*`                                                               | default SMTP server for email nodes (`ENGINE_SMTP_HOST` and `_FROM` are required by compose) |
| `WORKER_REPLICAS`, `ENGINE_HTTP_ALLOWED_HOSTS`, `OTEL_EXPORTER_OTLP_ENDPOINT` | optional                                                                                     |

**Back up the keyring and `SESSION_SECRET` in a secret manager, separately from database
backups.** If the keyring is lost, credentials and webhook secrets in the database cannot be
decrypted ([backup-restore.md](backup-restore.md)).

Known gaps in the shipped files (found by reading them; not exercised in a deployment):

- `FLOWFORGE_ACME_EMAIL` appears in `.env.production.example`, but neither
  `compose.production.yaml` nor the Caddyfile references it, so it has no effect.
- The worker gets `ENGINE_SMTP_PORT=465` by default but no `ENGINE_SMTP_TLS`, which defaults to
  `none` in `config.Load`. Email nodes would therefore speak plaintext SMTP to an implicit-TLS
  port. Add `ENGINE_SMTP_TLS: tls` (or use port 587 with `starttls`) through an override; see
  [configuration.md](configuration.md#what-composeproductionyaml-passes-through).

## 3. Validate the configuration

[`scripts/validate-production-config.sh`](../../scripts/validate-production-config.sh) renders
the compose file with the **example** env file (`docker compose … config`) and checks that:

1. no `image:` line uses `:latest`;
2. the three application images are required variables and the example uses `@sha256:` digests;
3. only `web` publishes ports;
4. the `backend` network is `internal: true`;
5. `FLOWFORGE_ENV: production`, `FLOWFORGE_SEED_DEMO: "false"` and `PUBLIC_BASE_URL: https://`
   appear in `compose.production.yaml`.

The script runs as part of `make verify-release`. **Caveat:** check 5 greps for
`FLOWFORGE_SEED_DEMO: "false"` (double quotes), but `compose.production.yaml` contains
`FLOWFORGE_SEED_DEMO: 'false'` (single quotes). Read statically, that check fails as written. The
script was not run while writing this guide. The script validates the compose file, not your
`.env.production`. Your real secrets are validated at start-up by the services themselves:
`loadConfig` in the API and `productionProblems` in the engine (see
[configuration.md](configuration.md)).

## 4. Start

```bash
docker compose -f compose.production.yaml --env-file .env.production up -d --wait
```

Start-up order comes from `depends_on`:

1. `postgres` and `redis` must become healthy (`pg_isready`, `redis-cli ping`).
2. `migrate` runs `migrate up` once. It uses a goose PostgreSQL session advisory lock
   (`lock.NewPostgresSessionLocker` in `cmd/migrate/main.go`), so concurrent runs are safe.
   Services never migrate on start-up ([ADR-0002](../adr/0002-postgresql-source-of-truth.md)).
3. `orchestrator`, `worker` and `api` start only after `migrate` reports
   `service_completed_successfully`.
4. `web` starts after `api` is healthy.

If any service exits immediately, read its logs. Unsafe configuration makes the API exit with
code 78 and the engine exit with `invalid configuration: …`.

## 5. Health checks

| Process      | Liveness                                   | Readiness                                              | Compose health check                            |
| ------------ | ------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------- |
| API          | `GET :3000/healthz` (no dependency checks) | `GET :3000/readyz` (PostgreSQL + Redis, 503 otherwise) | `node -e fetch('http://127.0.0.1:3000/readyz')` |
| orchestrator | `GET :9090/livez`                          | `GET :9090/readyz` (PostgreSQL + Redis)                | `orchestrator healthcheck` (`app.Healthcheck`)  |
| worker       | `GET :9091/livez`                          | `GET :9091/readyz`                                     | `worker healthcheck`                            |

Liveness deliberately ignores dependencies (`observability.NewServer`), so a short database blip
does not cause restart loops. These ports are on the internal network only; the API's
`/healthz` is not routed by Caddy (Caddy forwards only `/api/*`).

Metrics: API on `:9464/metrics` (a separate listener in `main.ts`), engine on `/metrics` of the
ops port. No published port exposes them.

## 6. Smoke test

```bash
docker compose -f compose.production.yaml --env-file .env.production ps        # all healthy
curl -fsSI https://<domain>/ | grep -i content-security-policy                  # Caddy + TLS
curl -fsS  https://<domain>/api/v1/openapi.json | head -c 200                   # API via proxy
curl -fsSI https://<domain>/api/v1/openapi.json | grep -i x-flowforge-mode      # "standard"
docker compose -f compose.production.yaml --env-file .env.production \
  exec orchestrator orchestrator healthcheck && echo orchestrator ready
```

Then register the first account in the UI, publish a small workflow (manual trigger → log) and
run it. The execution should reach `SUCCEEDED` and the timeline should show the events.

## External managed PostgreSQL and Redis

Point `DATABASE_URL` / `REDIS_URL` at the managed services and stop starting the bundled ones.

- **PostgreSQL:** use `sslmode=verify-full` (and `sslrootcert=` if the provider's CA is not in
  the system store), for example
  `postgres://flowforge:<pw>@db.example.net:5432/flowforge?sslmode=verify-full`. The engine
  parses the URL with `pgxpool.ParseConfig` and the API with `pg.Pool({connectionString})`, so
  both honour the libpq-style parameters. The engine sets `statement_timeout=30000` and
  `idle_in_transaction_session_timeout=60000` per connection (`persistence.Open`), and the API
  sets a 15 s statement timeout. Budget connections as described in
  [scaling.md](scaling.md#postgresql-connection-budget).
- **Redis:** use `rediss://` (TLS). The engine uses `redis.ParseURL` and the API uses ioredis.
  Keep the semantics of the bundled server: `maxmemory-policy noeviction` and persistence (AOF).
  Redis is transport only, and the reconciler regenerates lost messages from PostgreSQL
  ([06-reconciliation](../deep-dives/06-reconciliation.md)). But an evicting policy can silently
  drop stream entries or consumer-group state under memory pressure, which turns normal
  operation into continuous recovery. The engine creates consumer groups only at process start
  (`EnsureGroup` in `execution/worker.go` and `orchestration/consumer.go`), so a stream deleted
  under a running process stays broken until that process restarts.

The two services need network paths that `backend` (internal) does not provide. Attach the
engine and API to `egress`, or to a dedicated network that routes to the providers:

```yaml
# compose.external-data.yaml (example, not shipped)
services:
  postgres: { profiles: [disabled] }
  redis: { profiles: [disabled] }
  migrate:
    depends_on: !reset {}
    networks: [backend, egress]
  orchestrator:
    depends_on: !override
      migrate: { condition: service_completed_successfully }
    networks: [backend, egress]
  worker:
    depends_on: !override
      migrate: { condition: service_completed_successfully }
  api:
    depends_on: !override
      migrate: { condition: service_completed_successfully }
```

(`!reset` / `!override` need a recent Compose v2. Test the merged file with
`docker compose -f compose.production.yaml -f compose.external-data.yaml config`.)
[`scripts/backup.sh`](../../scripts/backup.sh) and [`scripts/restore.sh`](../../scripts/restore.sh)
run `pg_dump`, `pg_restore` and `redis-cli` with `docker compose exec` against the bundled
services. With managed services, use the provider's backups/PITR or run `pg_dump` against the
external URL yourself.

## Resource limits

From `deploy.resources.limits` in `compose.production.yaml`:

| Service      | CPUs | Memory | Replicas                                                                             |
| ------------ | ---- | ------ | ------------------------------------------------------------------------------------ |
| postgres     | 2    | 2g     | 1 (`max_connections=200`, `shared_buffers=512MB`, `log_min_duration_statement=1000`) |
| redis        | 1    | 768m   | 1 (`maxmemory 512mb`)                                                                |
| orchestrator | 1    | 512m   | 2                                                                                    |
| worker       | 1    | 512m   | `WORKER_REPLICAS` (default 2)                                                        |
| api          | 1    | 768m   | 1                                                                                    |
| web          | 1    | 256m   | 1                                                                                    |
| migrate      | –    | –      | one-shot                                                                             |

These are starting points, not measured sizing. Engine and API containers are `read_only: true`
with `no-new-privileges`. Logs use the `json-file` driver with 5 × 20 MB rotation.

## Limitations

- **Not highly available.** Losing the host means downtime until it is restored
  ([ADR-0014](../adr/0014-single-host-deployment-baseline.md)). Orchestrator replicas protect
  against a process crash, not a host failure.
- **No observability stack in production compose.** Prometheus, Grafana and the OTel Collector
  exist only in the development `compose.yaml` (`observability` profile). To scrape production,
  run Prometheus attached to the `backend` network (the targets `api:9464`,
  `orchestrator:9090` and `worker:9091` are only reachable there) and reuse
  [`infrastructure/prometheus`](../../infrastructure/prometheus). See
  [observability.md](observability.md).
- **No alert routing.** `infrastructure/prometheus/alerts.yml` defines rules but no
  Alertmanager is configured anywhere.
- **Shutdown grace.** `compose.production.yaml` sets no `stop_grace_period`, so Docker's default
  SIGTERM→SIGKILL window (10 s) is shorter than `ENGINE_SHUTDOWN_GRACE` (25 s). See
  [upgrades.md](upgrades.md#restart-order-and-graceful-shutdown).

Next: [upgrades.md](upgrades.md), [scaling.md](scaling.md), [backup-restore.md](backup-restore.md),
[troubleshooting.md](troubleshooting.md).
