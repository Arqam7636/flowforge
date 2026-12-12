#!/usr/bin/env bash
# Runs the same security scanners as CI (.github/workflows/security.yml) locally.
# Writes reports to ./security-reports and exits non-zero if any scanner fails its threshold
# (docs/security/vulnerability-policy.md). Requires Docker, pnpm and Go.
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=security-reports
mkdir -p "$OUT"
status=0
step() { echo; echo "== $*"; }

step "pnpm audit (production dependencies, fail on >= high)"
pnpm audit --prod --audit-level high --json > "$OUT/pnpm-audit.json"; rc=$?
pnpm audit --prod --audit-level high || true
[ $rc -ne 0 ] && status=1

step "govulncheck (engine)"
( cd services/engine && GOTOOLCHAIN=go1.27.5 go run golang.org/x/vuln/cmd/govulncheck@v1.11.0 ./... ) | tee "$OUT/govulncheck.txt"; [ "${PIPESTATUS[0]}" -ne 0 ] && status=1

step "gitleaks (full git history)"
docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.30.1 git /repo --redact --config /repo/.gitleaks.toml \
  --report-format json --report-path /repo/$OUT/gitleaks.json --exit-code 1; [ $? -ne 0 ] && status=1

step "Trivy (container images, fail on fixable HIGH/CRITICAL)"
for img in engine api web; do
  docker image inspect "flowforge/$img:dev" >/dev/null 2>&1 || { echo "image flowforge/$img:dev missing; run 'make up' first"; status=1; continue; }
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v flowforge-trivy-cache:/root/.cache aquasec/trivy:0.77.0 image \
    --ignore-unfixed --severity HIGH,CRITICAL --exit-code 1 --no-progress --format table "flowforge/$img:dev" | tee "$OUT/trivy-$img.txt"
  [ "${PIPESTATUS[0]}" -ne 0 ] && status=1
done

echo
[ $status -eq 0 ] && echo "security-scan: all scanners passed" || echo "security-scan: FAILED (see $OUT/)"
exit $status
