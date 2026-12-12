# GitHub repository settings (manual)

These cannot be configured from the repository contents and must be set by the owner after the
first push.

1. **Branch protection / ruleset for `main`**: require pull requests, at least one approval,
   dismiss stale approvals, require conversation resolution, block force pushes and deletions,
   require linear history (optional).
2. **Required status checks**: `TypeScript (format, lint, typecheck, unit tests, contracts drift)`,
   `Go (fmt, vet, lint, test, race)`, `Integration (migrations, Go engine, API) on real Postgres + Redis`,
   `End-to-end (Playwright on the compose stack)`, `Build container images`,
   `Dependency audit (pnpm audit, govulncheck)`, `Secret scan (gitleaks)`,
   `Container scan (Trivy) + SBOM (Syft)`, `CodeQL (javascript-typescript)`, `CodeQL (go)`.
3. **Actions settings**: "Read repository contents" default token permission; require approval
   for workflows from first-time contributors; allow only SHA-pinned actions if your plan
   supports the policy.
4. **Environments**: create `release` with required reviewers and restrict it to tags `v*`.
5. **Security**: enable private vulnerability reporting, Dependabot alerts and security updates,
   secret scanning and push protection, code scanning (CodeQL results upload).
6. **Packages**: after the first release, set GHCR package visibility and link packages to the
   repository.
7. Replace `OWNER/REPO` placeholders in `.github/ISSUE_TEMPLATE/config.yml` and
   `.env.production.example`.
