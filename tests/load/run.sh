#!/usr/bin/env bash
# Runs k6 scenarios inside the compose network (pinned k6 image) and records, per run:
#   results/<scenario>-<ts>.json         k6 summary (API latency, errors, throughput)
#   results/<scenario>-<ts>.engine.txt   engine-side outcome from PostgreSQL (end-to-end latency,
#                                        statuses, time to drain after load stops)
#   results/<scenario>-<ts>.stats.csv    container CPU/memory samples every 5 s
# Usage: tests/load/run.sh [scenario ...]   (default: list create webhook branching parallel)
# Env: DURATION (default 5m for create, 1m otherwise), RATE (default 25), WORKERS (default 1),
#      WORKER_CONCURRENCY (default 16).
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
psql() { docker compose exec -T postgres psql -U flowforge -d flowforge -At -c "$1"; }

for sc in "${SCENARIOS[@]}"; do
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  dur=${DURATION:-$([[ $sc == create ]] && echo 5m || echo 1m)}
  echo "== scenario=$sc duration=$dur rate=${RATE:-25} workers=$WORKERS concurrency=${WORKER_CONCURRENCY:-16}"
  ( while true; do docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' | sed "s/^/$(date -u +%H:%M:%S),/"; sleep 5; done ) > "$OUT/$sc-$ts.stats.csv" &
  STATS_PID=$!
  start=$(psql "SELECT now()")
  set +e
  docker run --rm --network "$NETWORK" -v "$PWD/tests/load:/scripts:ro" -v "$PWD/$OUT:/out" \
    -e BASE_URL=http://web:8080 -e SCENARIO="$sc" -e DURATION="$dur" -e RATE="${RATE:-25}" \
    "$K6_IMAGE" run --quiet --summary-export "/out/$sc-$ts.json" /scripts/scenarios.js
  code=$?
  set -e
  # k6 includes setup() data in the summary, which holds the load user's session cookie, CSRF
  # token and webhook secrets. Strip it so results can be shared or committed safely.
  python3 -c "import json,sys; p=sys.argv[1]; d=json.load(open(p)); d.pop('setup_data',None); json.dump(d,open(p,'w'),indent=2)" "$OUT/$sc-$ts.json" 2>/dev/null || true
  load_end=$(psql "SELECT now()")
  # Wait (up to 5 min) for every execution created during the run to reach a terminal state.
  for _ in $(seq 1 300); do
    active=$(psql "SELECT count(*) FROM executions WHERE created_at >= '$start' AND finished_at IS NULL")
    [[ "$active" == "0" ]] && break
    sleep 1
  done
  kill $STATS_PID 2>/dev/null || true
  {
    echo "scenario=$sc duration=$dur rate=${RATE:-25} workers=$WORKERS k6_exit=$code"
    echo "statuses:"; psql "SELECT status, count(*) FROM executions WHERE created_at >= '$start' GROUP BY 1 ORDER BY 1"
    echo "end_to_end_ms(p50|p95|p99|max) for executions created during the run:"
    psql "SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY ms))||'|'||round(percentile_cont(0.95) WITHIN GROUP (ORDER BY ms))||'|'||round(percentile_cont(0.99) WITHIN GROUP (ORDER BY ms))||'|'||round(max(ms)) FROM (SELECT extract(epoch FROM finished_at - created_at)*1000 AS ms FROM executions WHERE created_at >= '$start' AND finished_at IS NOT NULL) t"
    echo "drain_seconds_after_load_stopped:"
    psql "SELECT round(extract(epoch FROM max(finished_at) - '$load_end'::timestamptz)::numeric, 1) FROM executions WHERE created_at >= '$start'"
    echo "still_active:"; psql "SELECT count(*) FROM executions WHERE created_at >= '$start' AND finished_at IS NULL"
  } | tee "$OUT/$sc-$ts.engine.txt"
  echo "scenario $sc exit=$code (k6 summary: $OUT/$sc-$ts.json)"
done
