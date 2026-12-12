## What and why

<!-- What does this change and why is it needed? Link issues. -->

## How it was verified

<!-- Commands you ran and their results. Do not claim checks you did not run. -->

- [ ] `make verify`
- [ ] `make test-integration` (if engine/API/database behaviour changed)
- [ ] `make test-e2e` (if user journeys changed)

## Checklist

- [ ] Execution semantics changes are reflected in `docs/architecture/execution-semantics.md`
- [ ] Schema changes are a new migration in `database/migrations` (no edits to applied ones)
- [ ] Generated contracts regenerated (`make contracts-check` passes)
- [ ] No secrets, tokens or credential plaintext in code, logs, fixtures or screenshots
- [ ] Docs/ADRs updated where behaviour or decisions changed
