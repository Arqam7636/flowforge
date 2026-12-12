#!/usr/bin/env bash
# Measures coverage: Go (unit + integration, merged per package) and TypeScript (Vitest V8).
# Requires Docker for the integration parts. Reports land in ./coverage.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p coverage
( cd services/engine && go test -count=1 -tags integration -timeout 25m -coverpkg=./internal/... -coverprofile=../../coverage/engine.out ./... >/dev/null )
( cd services/engine && go tool cover -func=../../coverage/engine.out | tail -1 )
pnpm --filter @flowforge/workflow-schema exec vitest run --coverage --coverage.reportsDirectory=../../coverage/workflow-schema
pnpm --filter @flowforge/api exec vitest run --coverage --coverage.reportsDirectory=../../coverage/api
pnpm --filter @flowforge/web exec vitest run --coverage --coverage.reportsDirectory=../../coverage/web
