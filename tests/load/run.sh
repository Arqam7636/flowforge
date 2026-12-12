#!/usr/bin/env bash
# Runs k6 scenarios inside the compose network (k6 image pinned) and records results plus container
# resource usage. Usage: tests/load/run.sh [scenario ...]  (default: list create webhook branching parallel)
# Env: DURATION (default 5m for create, 1m otherwise), RATE, WORKERS (worker replicas, default 1).
set -euo pipefail
cd "$(dirname "$0")/../.."
K6_IMAGE=grafana/k6:2.4.0
SCENARIOS=("$@"); [[ ${#SCENARIOS[@]} -eq 0 ]] && SCENARIOS=(list create webhook branching parallel)
WORKERS=${WORKERS:-1}
OUT=tests/load/results
mkdir -p "$OUT"

export COMPOSE_FILE=compose.yaml:tests/load/compose.load.yaml
docker compose up -d --wait --scale worker="$WORKERS" >/dev/null
NETWORK=$(docker network ls --format '{{.Name}}' | grep -E '^flowforge_backend$')

for sc in "${SCENARIOS[@]}"; do
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  dur=${DURATION:-$([[ $sc == create ]] && echo 5m || echo 1m)}
  echo "== scenario=$sc duration=$dur rate=${RATE:-25} workers=$WORKERS"
  # Sample container CPU/memory every 5 s while the test runs.
  ( while true; do docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' | sed "s/^/$(date -u +%H:%M:%S),/"; sleep 5; done ) > "$OUT/$sc-$ts.stats.csv" &
  STATS_PID=$!
  set +e
  docker run --rm --network "$NETWORK" -v "$PWD/tests/load:/scripts:ro" -v "$PWD/$OUT:/out" \
    -e BASE_URL=http://web:8080 -e SCENARIO="$sc" -e DURATION="$dur" -e RATE="${RATE:-25}" \
    "$K6_IMAGE" run --quiet --summary-export "/out/$sc-$ts.json" /scripts/scenarios.js
  code=$?
  set -e
  kill $STATS_PID 2>/dev/null || true
  echo "scenario $sc exit=$code (summary: $OUT/$sc-$ts.json)"
done
