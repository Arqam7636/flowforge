# Backup and restore

## What to back up

| Data                                             | How                                                                                                               | Why                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| PostgreSQL                                       | `scripts/backup.sh compose.production.yaml /secure/backups` (pg_dump custom format, checksum, archive self-check) | Source of truth for everything                                                   |
| Encryption keyring (`FLOWFORGE_ENCRYPTION_KEYS`) | Store in your secret manager / offline vault, **separately** from DB backups                                      | Without it, credentials and webhook secrets in a restored DB cannot be decrypted |
| `SESSION_SECRET`                                 | Secret manager                                                                                                    | Losing it only invalidates CSRF tokens; sessions continue after re-login         |
| `.env.production`                                | Secret manager                                                                                                    | Reproducible deployment                                                          |
| Caddy data volume                                | optional                                                                                                          | Certificates are re-issued automatically if lost                                 |
| Redis                                            | **not needed**                                                                                                    | Transport only; the reconciler regenerates messages from PostgreSQL              |

Schedule backups with cron/systemd timers (e.g. hourly with 7-day retention, daily with 30-day
retention) and copy them off-host. For point-in-time recovery use a managed PostgreSQL service or
WAL archiving (pgBackRest/WAL-G) — not included in the single-host baseline.

## Restore procedure

```bash
scripts/restore.sh /secure/backups/flowforge-20261212T020000Z.dump compose.production.yaml
```

The script verifies the checksum, stops application services, recreates the database, restores,
flushes Redis transport data, re-applies migrations (no-op if versions match) and starts the
stack. Executions that were `RUNNING` at backup time are recovered by the reconciler: expired
leases are retried (idempotent operations) or marked `OUTCOME_UNKNOWN` (non-idempotent ones).

## Restore drill

`node scripts/backup-restore-drill.mjs` runs the whole cycle against the **development** stack:
create data → back up → delete data → restore → verify the data and run a workflow. It is
destructive for local data only.

Run it with `make backup-restore-drill`. The last recorded run (2026-12-12) passed. Its output is in
[`docs/verification/evidence/backup-restore-drill-2026-12-12.txt`](../verification/evidence/backup-restore-drill-2026-12-12.txt):
the marker workflow and execution were restored, the user signed in, and a new execution succeeded.
Writing the drill also uncovered two bugs, both fixed:

- `backup.sh`/`restore.sh` failed on bash 3.2;
- the `web` service had no health check.

Rerun the drill on your own infrastructure before you rely on these procedures.

Both scripts assume the bundled `postgres` service of the compose file (they use
`docker compose exec postgres pg_dump` / `pg_restore`). With an external managed PostgreSQL, use
the provider's backups or run `pg_dump`/`pg_restore` against `DATABASE_URL` yourself.

## Key rotation

See [credential-encryption.md](../security/credential-encryption.md#rotation). Keep every key
that may still be referenced by a backup you might restore.
