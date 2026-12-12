# Upgrades and rollback

This procedure applies to the single-host deployment in [deployment.md](deployment.md). It
relies on three properties of the code:

- **All execution state is in PostgreSQL.** Redis carries only messages and wake-ups, and the
  reconciler rebuilds lost messages from the database (`Engine.Reconcile` in
  `services/engine/internal/orchestration/reconcile.go`). Any engine process can therefore be
  restarted at any time without losing work.
- **Schema changes come only from `database/migrations`**, applied by the one-shot `migrate`
  binary, never at service start ([ADR-0002](../adr/0002-postgresql-source-of-truth.md),
  `AGENTS.md` invariant 2).
- **Migrations are forward-only in practice.** Each file has a goose `Down` section for local
  use, but production refuses to run it without an explicit override (below).

## Before you start

1. Read [`CHANGELOG.md`](../../CHANGELOG.md) for the target release. Look for migration notes,
   new required variables and changed defaults. Compare the new
   `.env.production.example`, `compose.production.yaml` and
   [configuration.md](configuration.md) against your files.
2. **Take a backup** and copy it off-host:

   ```bash
   scripts/backup.sh compose.production.yaml /secure/backups
   ```

   The script runs `pg_dump --format=custom`, checks the archive with `pg_restore --list` and
   writes a `.sha256` file ([backup-restore.md](backup-restore.md)). Confirm that the keyring in
   your secret manager matches the running `FLOWFORGE_ENCRYPTION_KEYS`.

3. Check the current schema version:

   ```bash
   docker compose -f compose.production.yaml --env-file .env.production run --rm migrate migrate status
   ```

## Procedure

Set `C="docker compose -f compose.production.yaml --env-file .env.production"` (add `-f` for
any override files you use).

1. **Update digests.** Replace `FLOWFORGE_ENGINE_IMAGE`, `FLOWFORGE_API_IMAGE` and
   `FLOWFORGE_WEB_IMAGE` in `.env.production` with the `@sha256:` digests from the release notes
   (published by `.github/workflows/release.yml`). Keep the old values so you can roll back.
2. **Pull:** `$C pull`
3. **Migrate:** `$C run --rm migrate migrate up`. `cmd/migrate/main.go` takes a goose
   PostgreSQL session advisory lock (`lock.NewPostgresSessionLocker`), so an accidental second
   run waits instead of racing. It prints each applied file and the final version. If it fails,
   stop here: the old code is still running against a schema that goose recorded as
   partially or not applied.
4. **Restart service by service** in the order below, using `--no-deps` so Compose does not
   recreate dependencies, and wait for each one to become healthy:

   ```bash
   $C up -d --no-deps --wait orchestrator
   $C up -d --no-deps --wait worker
   $C up -d --no-deps --wait api
   $C up -d --no-deps --wait web
   ```

5. **Verify:** `$C ps`, the smoke test in [deployment.md](deployment.md#6-smoke-test), and the
   Grafana engine and queue dashboards ([observability.md](observability.md)). The outbox
   backlog and the oldest READY task age should return to their usual levels.

Compose recreates the containers of a service rather than performing a zero-downtime rolling
update. Expect a brief interruption of the API, and SSE clients reconnecting with
`Last-Event-ID`.

## Restart order and graceful shutdown

| Order | Service      | Why this position                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | migrate      | New code may need the new schema. Expand-only migrations (below) keep the old code working in the meantime.                                                                                                                                                                                                                                                                                                                             |
| 1     | orchestrator | It owns every state transition except claim/complete. On SIGTERM `cmd/orchestrator/main.go` cancels its loops and waits up to `ENGINE_SHUTDOWN_GRACE`. Unacknowledged `ff:orchestrator` messages are re-claimed by the other replica with `XAUTOCLAIM` after `ENGINE_CLAIM_IDLE`, and the reconciler re-advances stalled executions. With `replicas: 2` both containers are recreated, so progress pauses until the new ones are ready. |
| 2     | worker       | On SIGTERM `Worker.Run` (`execution/worker.go`) stops reading and lets in-flight attempts finish for `ENGINE_SHUTDOWN_GRACE` (default 25 s). It then abandons the rest without acknowledging them. Their leases expire (`ENGINE_LEASE_DURATION`, 30 s) and the reconciler resolves them: idempotent nodes go to `RETRY_WAIT`, **non-idempotent nodes become `OUTCOME_UNKNOWN`** (`leaseRecoveryOutcome`).                               |
| 3     | api          | Stateless. Executions it created are already durable (execution + outbox row in one transaction, `insertQueuedExecution`). SSE streams close on shutdown (`ExecutionStreamService.onApplicationShutdown`) and clients resume.                                                                                                                                                                                                           |
| 4     | web          | The SPA is built against the API contract. Serving a new SPA in front of an old API is the riskier mismatch, so web goes last.                                                                                                                                                                                                                                                                                                          |

**Grace period gap.** `compose.production.yaml` sets no `stop_grace_period` for any service, so
Docker sends SIGKILL 10 s after SIGTERM by default. That is shorter than the engine's own
25 s drain. A worker killed mid-drain has the same effect as an abandoned attempt, which means
more lease recoveries and possibly more `OUTCOME_UNKNOWN` nodes than a clean drain would
produce. Add an override (not shipped):

```yaml
services:
  worker: { stop_grace_period: 40s } # > ENGINE_SHUTDOWN_GRACE (25s) + margin
  orchestrator: { stop_grace_period: 40s }
  api: { stop_grace_period: 15s }
```

To keep `OUTCOME_UNKNOWN` to a minimum during upgrades, schedule them when few non-idempotent
nodes (email, POST/PATCH without `idempotent: true`) are in flight. See
[troubleshooting.md](troubleshooting.md) for how to handle nodes that do end in
`OUTCOME_UNKNOWN`.

## Migration compatibility rules

During steps 3–4, old binaries run against the new schema. Every migration in a release must
therefore be **expand-only**, with destructive changes postponed to a later release (contract):

| Change                                     | Expand (release N)                                                                                                                                                                                                                                                                    | Contract (release N+1 or later)                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| New column                                 | Add as nullable or with a default; old `INSERT`s must still succeed                                                                                                                                                                                                                   | Add `NOT NULL` once all writers set it              |
| Rename column/table                        | Add the new one, write both (or backfill), read the new one                                                                                                                                                                                                                           | Drop the old one when no running code references it |
| Drop column/table                          | Stop using it in code first                                                                                                                                                                                                                                                           | Drop                                                |
| New enum/state value (`CHECK` constraints) | Widen the constraint before code writes the value                                                                                                                                                                                                                                     | Narrow only after no row/code uses the old value    |
| State-machine change                       | Add the edge to `node_state_transition_allowed` / `execution_status_transition_allowed` (00003) before code uses it                                                                                                                                                                   | Remove edges only when no code path performs them   |
| Queue message change                       | Consumers validate against `queue-message.v1.schema.json` (`"v": {"const": 1}`, `additionalProperties: false`) in `queue.ParseMessage` and dead-letter anything else. Even an added field is a breaking change for old consumers: upgrade every consumer before any producer emits it | Remove old producers first                          |

These rules matter here because the database enforces behaviour directly:

- The guard triggers (`executions_transition_guard`, `node_executions_transition_guard`) reject
  illegal transitions with `check_violation`. A new code path that needs a new edge fails
  until the migration that adds the edge has run.
- `CHECK` constraints on status, topics (`outbox_events_topic`) and payload sizes reject unknown
  values the same way.
- Both the engine (sqlc, `database/queries`) and the API (the Drizzle mirror in
  `apps/api/src/db/schema.ts`, checked by `apps/api/test/integration/schema-drift.int.test.ts`)
  name columns explicitly. Dropping a column that the old code still names breaks that code
  immediately.
- Long-running DDL takes locks. Engine connections set `statement_timeout=30000`
  (`persistence.Open`) and the API sets 15 s, so requests blocked behind a lock fail instead of
  queueing forever. Plan heavy backfills as batched jobs, not single migrations.

`TestMigrationsRoundTrip` (`services/engine/internal/itest/triggers_test.go`) applies all
migrations, rolls back to 0 and re-applies them on an empty database. That proves the `Down`
sections are syntactically consistent. It does not prove that a down migration preserves data.

## Rollback

**Application-only rollback** (no migration in the release, or only expand migrations): put the
previous digests back in `.env.production`, `$C pull`, and restart in the same order. Because
expand migrations are compatible with the old code, the new schema stays in place.

**Schema rollback** is deliberately hard:

```bash
$C run --rm -e MIGRATE_ALLOW_DOWN=true migrate migrate down-to <version>
```

`cmd/migrate/main.go` refuses `down-to` when `FLOWFORGE_ENV=production` unless
`MIGRATE_ALLOW_DOWN=true`. The guard compares against `production` only, so it does **not**
protect a `demo` deployment. Down sections drop the objects their Up created. For
`00003_execution_engine.sql` that means every execution table, i.e. data loss. Treat schema
downgrades as unsupported in production, consistent with AGENTS.md ("forward-only in practice").
Fix forward with a new migration instead.

**Restore from backup** is the last resort when a migration damaged data:

```bash
scripts/restore.sh /secure/backups/flowforge-<timestamp>.dump compose.production.yaml
```

It verifies the checksum, stops `web api orchestrator worker`, recreates the database, restores
it, runs `FLUSHDB` on Redis, re-runs `migrate up` and starts the stack. Note that `migrate up`
uses the image in `.env.production`, so set the **old** digests first if the backup predates
the new schema. Everything written after the backup is lost. Executions that were running at
backup time are recovered by the reconciler (`RUNNING` nodes with expired leases are retried or
become `OUTCOME_UNKNOWN`), and their external side effects may repeat. Restoring requires the
keyring that was active when the backup was taken. Never delete a key that a retained backup
may still need ([backup-restore.md](backup-restore.md)).
