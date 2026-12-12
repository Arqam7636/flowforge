#!/usr/bin/env bash
# Runs the fault-injection suite against the compose stack with fast timing settings.
#   tests/resilience/run.sh [scenario-name ...]
set -euo pipefail
cd "$(dirname "$0")/../.."
export COMPOSE_FILE=compose.yaml:tests/resilience/compose.resilience.yaml
docker compose up -d --wait
exec node tests/resilience/run.mjs "$@"
