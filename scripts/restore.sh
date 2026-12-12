#!/usr/bin/env bash
# DESTRUCTIVE: replaces the FlowForge database with a backup created by scripts/backup.sh.
#
#   scripts/restore.sh <backup.dump> [compose-file]
#
# Application services are stopped first so nothing writes during the restore. After restart the
# orchestrator's reconciler re-dispatches any work that was in flight when the backup was taken.
set -euo pipefail
DUMP=${1:?usage: scripts/restore.sh <backup.dump> [compose-file]}
COMPOSE_FILE=${2:-compose.yaml}
ENV_ARGS=()
[[ -f .env.production && "$COMPOSE_FILE" == "compose.production.yaml" ]] && ENV_ARGS=(--env-file .env.production)
dc() { docker compose -f "$COMPOSE_FILE" ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$@"; }

[[ -f "$DUMP.sha256" ]] && shasum -a 256 -c "$DUMP.sha256"
if [[ "${FLOWFORGE_RESTORE_CONFIRM:-}" != "yes" ]]; then
  read -r -p "This REPLACES the database with $DUMP. Type 'restore' to continue: " ans
  [[ "$ans" == "restore" ]] || { echo "aborted"; exit 1; }
fi

dc stop web api orchestrator worker
dc exec -T postgres psql -U flowforge -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'flowforge' AND pid <> pg_backend_pid();" \
  -c "DROP DATABASE IF EXISTS flowforge;" -c "CREATE DATABASE flowforge OWNER flowforge;"
dc exec -T postgres pg_restore -U flowforge -d flowforge --no-owner --no-privileges --exit-on-error < "$DUMP"
# Redis may contain messages referring to the old state; they are harmless (consumers re-check
# durable state), but flushing them avoids noise. The reconciler regenerates what is needed.
dc exec -T redis sh -c 'redis-cli ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD" --no-auth-warning} FLUSHDB' > /dev/null
dc run --rm migrate migrate up
dc up -d --wait
echo "restore complete from $DUMP"
