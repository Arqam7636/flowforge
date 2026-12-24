# GitHub repository settings (manual)

These cannot be configured from the repository contents and must be set by the owner after the
first push.

1. **Branch ruleset** (Settings → Rules → Rulesets → New branch ruleset), named
   `protect-main-and-develop`, enforcement **Active**, targeting the patterns `main` and `develop`:
   - Bypass list: **Repository admin**, mode **For pull requests only** (the sole maintainer cannot
     approve their own pull request; direct pushes stay blocked for everyone).
   - Restrict deletions; block force pushes.
   - Require a pull request before merging: 1 approval, dismiss stale approvals on new commits,
     require review from Code Owners (`.github/CODEOWNERS`), require approval of the most recent
     reviewable push, require conversation resolution.
   - Require status checks to pass: require branches to be up to date; do not require checks on
     creation. Checks are listed in item 2. Every listed job runs on every pull request (no path
     filters); a required check that never runs blocks merging, so remove a check here if its
     workflow gains `paths:` filters.
   - Require code scanning results: CodeQL, alerts `Errors`, security alerts `High or higher`.
   - Linear history is not required: pull requests are merged with merge commits.
2. **Required status checks**: `TypeScript (format, lint, typecheck, unit tests, contracts drift)`,
   `Go (fmt, vet, lint, test, race)`, `Integration (migrations, Go engine, API) on real Postgres + Redis`,
   `End-to-end (Playwright on the compose stack)`, `Build container images`,
   `Dependency audit (pnpm audit, govulncheck)`, `Secret scan (gitleaks)`,
   `Container scan (Trivy) + SBOM (Syft)`, `CodeQL (javascript-typescript)`, `CodeQL (go)`.
3. **Actions settings**: "Read repository contents" default token permission; do not allow
   GitHub Actions to create or approve pull requests; require approval for fork pull request
   workflows from all external contributors; allow only SHA-pinned actions if your plan supports
   the policy.
   **General → Pull Requests**: automatically delete head branches.
4. **Environments**: create `release` with required reviewers and restrict it to tags `v*`.
5. **Security**: enable private vulnerability reporting, Dependabot alerts and security updates,
   secret scanning and push protection, code scanning (CodeQL results upload).
6. **Packages**: after the first release, set GHCR package visibility and link packages to the
   repository.
7. Replace `OWNER/REPO` placeholders in `.github/ISSUE_TEMPLATE/config.yml` and
   `.env.production.example`.
