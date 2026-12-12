#!/usr/bin/env bash
# Creates a consistent logical backup of the FlowForge database (pg_dump custom format).
# Redis is NOT backed up: it holds only transport/wake-up data that the reconciler regenerates
# from PostgreSQL (ADR-0003/0004). Encryption keys are NOT in the dump — back them up separately.
#
#   scripts/backup.sh [compose-file] [output-dir]
set -euo pipefail
COMPOSE_FILE=${1:-compose.yaml}
OUT_DIR=${2:-backups}
ENV_ARGS=()
[[ -f .env.production && "$COMPOSE_FILE" == "compose.production.yaml" ]] && ENV_ARGS=(--env-file .env.production)
mkdir -p "$OUT_DIR"
ts=$(date -u +%Y%m%dT%H%M%SZ)
file="$OUT_DIR/flowforge-$ts.dump"
docker compose -f "$COMPOSE_FILE" ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} exec -T postgres \
  pg_dump -U flowforge -d flowforge --format=custom --no-owner --no-privileges > "$file"
# Verify the archive is readable before declaring success.
docker compose -f "$COMPOSE_FILE" ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} exec -T postgres pg_restore --list < "$file" > /dev/null
shasum -a 256 "$file" > "$file.sha256"
echo "backup written: $file ($(du -h "$file" | cut -f1))"
