# ADR-0016: Toolchain and dependency version policy

## Context

Versions were verified against the npm registry, the Go module proxy, go.dev and Docker Hub on
2026-12-12.

## Decision

- Node.js **24.24.0** (LTS "Krypton"). Node 26 is also an active LTS; 24 was chosen for the
  maturity of native-module prebuilds (argon2) and broad ecosystem support. Upgrading is a
  one-line change in `.nvmrc`, `engines`, Dockerfiles and CI. `@types/node` stays on the same
  major as the runtime and moves with it; Dependabot ignores its major updates.
- TypeScript **6.0.3**, not 7.x: `typescript-eslint@8` supports `<6.1`, and TS 7 (native port)
  is not yet supported by the lint toolchain.
- Go **1.27.5** via the `toolchain` directive.
- PostgreSQL **18.7** (native `uuidv7()`), Redis **8.6.10**, Caddy **2.11.9**.
- `prom-client` is deprecated upstream in favour of `@prometheus-io/client` (same API); the
  latter is used.
- `openapi-typescript@7` declares a TypeScript 5 peer; it is used only for code generation and
  works with TS 6 (explicitly allowed in `pnpm-workspace.yaml`).
- Exact versions are pinned in manifests and lockfiles; container images are pinned to exact
  tags (and to digests in the production compose file); CI actions are pinned to commit SHAs.
  Dependabot proposes updates weekly.

## Consequences

Reproducible installs (`pnpm install --frozen-lockfile`, `go.sum`).
