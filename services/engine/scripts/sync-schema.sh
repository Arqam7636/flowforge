#!/bin/sh
# Copies the canonical workflow contract (packages/workflow-schema/schema) into the engine so it
# can be embedded with go:embed. Run via `go generate ./internal/workflow` or `make sync-schema`.
# internal/workflow/schemadata_drift_test.go fails if the copies diverge from the originals.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/../../packages/workflow-schema/schema"
dst="$here/internal/workflow/schemadata"
rm -rf "$dst"
mkdir -p "$dst/nodes"
cp "$src"/*.json "$dst/"
cp "$src"/nodes/*.json "$dst/nodes/"
