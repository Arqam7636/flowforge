#!/usr/bin/env bash
# The full benchmark suite recorded in docs/testing/performance.md. ~20 minutes.
set -euo pipefail
cd "$(dirname "$0")/../.."
LOG=tests/load/results/suite-$(date -u +%Y%m%dT%H%M%SZ).log
{
  echo "# host: $(uname -sm), $(sysctl -n hw.ncpu 2>/dev/null || nproc) CPUs; docker: $(docker info --format '{{.NCPU}} CPUs, {{.MemTotal}} bytes')"
  RATE=25 DURATION=5m WORKERS=1 bash tests/load/run.sh create
  RATE=25 DURATION=1m WORKERS=1 bash tests/load/run.sh list webhook branching parallel
  RATE=100 DURATION=1m WORKERS=2 bash tests/load/run.sh create
  for w in 1 2 4; do WORKER_CONCURRENCY=8 RATE=40 DURATION=1m WORKERS=$w bash tests/load/run.sh scaling; done
} 2>&1 | tee "$LOG"
docker compose up -d --wait --scale worker=1 >/dev/null
