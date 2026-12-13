#!/usr/bin/env bash
# Static checks for compose.production.yaml. Renders the file with the example env (placeholders
# are fine for rendering) and enforces deployment rules from docs/operations/deployment.md.
set -euo pipefail
cd "$(dirname "$0")/.."

rendered=$(docker compose -f compose.production.yaml --env-file .env.production.example config)
fail() { echo "production-config: $*" >&2; exit 1; }

# 1. No floating tags anywhere in the production file.
if grep -E '^\s*image:\s*\S+:latest\s*$' compose.production.yaml; then fail "uses a :latest tag"; fi

# 2. Application images must come from variables documented as digests.
for v in FLOWFORGE_ENGINE_IMAGE FLOWFORGE_API_IMAGE FLOWFORGE_WEB_IMAGE; do
  grep -q "\${$v:?" compose.production.yaml || fail "$v must be required"
  grep -q "^$v=.*@sha256:" .env.production.example || fail "$v example must use a digest"
done

# 3. Only the web (Caddy) service publishes ports.
published=$(echo "$rendered" | awk '/^  [a-z-]+:$/{svc=$1} /published:/{print svc}' | sort -u | tr -d ':')
[ "$published" = "web" ] || fail "only web may publish ports, found: $published"

# 4. Databases are only on the internal network.
echo "$rendered" | grep -A3 '^  backend:' | grep -q 'internal: true' || fail "backend network must be internal"

# 5. Production mode, no demo seeding, https base URL. Checked on the RENDERED config (compose
#    normalises quoting), so formatting changes to the YAML cannot break or bypass the check.
env_value() { echo "$rendered" | grep -E "^\s+$1:" | awk '{print $2}' | tr -d '"'"'" | sort -u; }
[ "$(env_value FLOWFORGE_ENV)" = "production" ] || fail "FLOWFORGE_ENV must be production everywhere (found: $(env_value FLOWFORGE_ENV | tr '\n' ' '))"
[ "$(env_value FLOWFORGE_SEED_DEMO)" = "false" ] || fail "demo seeding must be disabled"
case "$(env_value PUBLIC_BASE_URL)" in https://*) ;; *) fail "PUBLIC_BASE_URL must be https";; esac

echo "production-config: OK"
