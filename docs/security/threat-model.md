# Threat model (STRIDE)

Scope: FlowForge v1 as deployed by `compose.production.yaml` (single host, Caddy TLS edge,
internal network for PostgreSQL/Redis). This document is reviewed whenever a trust boundary
changes. "Test" columns point at the automated tests that verify a mitigation; residual risks are
listed at the end and are **not** fully mitigated.

## Assets

User accounts and sessions · workspace data (workflows, executions, outputs) · credential
secrets and webhook signing secrets · encryption keys and session secret · integrity of execution
state · availability of the execution plane · the host and its network position (SSRF target).

## Trust boundaries

```mermaid
flowchart LR
    B[Browser] -- TB1 TLS --> C[Caddy]
    X[Webhook senders] -- TB1 --> C
    C -- TB2 --> API
    API -- TB3 --> PG[(PostgreSQL)]
    API -- TB3 --> R[(Redis)]
    ENG[Orchestrator / Workers] -- TB3 --> PG
    ENG -- TB3 --> R
    ENG -- TB4 outbound --> EXT[External HTTP / SMTP]
    CI[GitHub Actions] -- TB5 --> IMG[(Images / releases)]
```

## Threats and mitigations

### Browser client & API (TB1/TB2)

| STRIDE | Threat                             | Mitigation                                                                                | Verification                                                                                                                                                                     |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S      | Credential stuffing / brute force  | Argon2id; Redis rate limits per IP and per account; uniform failure responses             | `apps/api/test/integration/auth.int.test.ts` (429 limits; uniform reset-request responses)                                                                                       |
| S      | Session theft via XSS              | HttpOnly cookies; strict CSP without inline scripts; outputs rendered as text, never HTML | API CSP + stored-XSS-as-JSON: `apps/api/test/integration/workflows.int.test.ts`; SPA CSP from Caddy: manual check (`docs/verification/evidence/production-smoke-2026-12-12.txt`) |
| S      | Session fixation                   | New random session on login, password change; old session revoked                         | `apps/api/test/integration/auth.int.test.ts`                                                                                                                                     |
| T      | CSRF                               | SameSite=Lax + synchronizer token (HMAC of session) + Origin check on unsafe methods      | `apps/api/test/integration/auth.int.test.ts`                                                                                                                                     |
| R      | Repudiation of admin actions       | Audit log of security-relevant mutations with actor, IP, request id                       | `apps/api/test/integration/{workflows,credentials,isolation}.int.test.ts`                                                                                                        |
| I      | Account enumeration                | Reset-request always 202; login uses dummy hash for unknown users                         | `apps/api/test/integration/auth.int.test.ts` (reset-request 202 for known and unknown emails)                                                                                    |
| I      | Cross-workspace data access (IDOR) | Membership guard per route, workspace-scoped queries, composite FKs; 404 for non-members  | `apps/api/test/integration/isolation.int.test.ts`                                                                                                                                |
| E      | Role escalation                    | Central permission matrix; owners only via transfer; admins cannot grant admin            | `apps/api/test/integration/rbac.int.test.ts`                                                                                                                                     |
| D      | Request floods / large bodies      | Global + per-route rate limits; body limits; SSE connection caps                          | `apps/api/test/integration/{workflows,webhooks,auth}.int.test.ts`                                                                                                                |
| T      | SQL injection                      | Parameterized queries only (Drizzle, sqlc); search wildcards escaped                      | `apps/api/test/integration/workflows.int.test.ts`                                                                                                                                |

### Webhook ingress (TB1)

| STRIDE | Threat            | Mitigation                                                                 | Verification                                                                          |
| ------ | ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| S      | Forged requests   | HMAC-SHA256 over raw body, constant-time compare, secret encrypted at rest | `apps/api/test/integration/webhooks.int.test.ts`, `apps/api/test/unit/crypto.test.ts` |
| T      | Replay            | ±300 s timestamp window + unique delivery key                              | `apps/api/test/integration/webhooks.int.test.ts`                                      |
| I      | Secret disclosure | Secret shown once; generic 401 responses                                   | `apps/api/test/integration/webhooks.int.test.ts` (generic 401)                        |
| D      | Flooding          | Per-endpoint and per-IP rate limits; body size limit; asynchronous 202     | `apps/api/test/integration/webhooks.int.test.ts` (429, 413)                           |

### Worker execution & outbound requests (TB4)

| STRIDE | Threat                                  | Mitigation                                                                                                    | Verification                                                                                                                                     |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| E      | Code execution via workflow definitions | No user code: declarative expressions, closed operation set (ADR-0013)                                        | `tests/fixtures/expressions/*` (TS + Go), `FuzzParseTemplate`, `FuzzValidate`                                                                    |
| I/E    | SSRF to metadata/internal services      | Dial-time IP validation, redirects disabled, scheme allowlist, exact-host allowlist (ADR-0012)                | `services/engine/internal/nodes/httpclient/client_test.go`, `internal/itest/triggers_test.go`                                                    |
| I      | DNS rebinding                           | Connect only to the address that was validated                                                                | `services/engine/internal/nodes/httpclient/client_test.go` (`rebind.example` resolving to loopback)                                              |
| D      | Slow/huge responses                     | Connect/header/overall timeouts; response size cap                                                            | `services/engine/internal/nodes/nodes_test.go`, `httpclient/client_test.go`                                                                      |
| D      | Resource exhaustion                     | Bounded worker pool; per-execution, per-workspace and global limits enforced in PostgreSQL                    | `services/engine/internal/itest/reliability_test.go`                                                                                             |
| I      | Secret leakage via outputs/logs         | Credentials injected only into outgoing requests; log/event redaction; HTTP node never echoes request headers | `apps/api/test/integration/credentials.int.test.ts`, `services/engine/internal/itest/triggers_test.go`, `tests/e2e/specs/04-credentials.spec.ts` |

### Data stores (TB3)

| STRIDE | Threat                             | Mitigation                                                                              | Verification                                                                                                                            |
| ------ | ---------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| I      | Database dump reveals secrets      | AES-256-GCM with AAD binding; session/reset tokens stored as SHA-256                    | `tests/fixtures/crypto/aes-gcm.json` via `apps/api/test/unit/crypto.test.ts` and `services/engine/internal/credentials/keyring_test.go` |
| T      | Ciphertext swapping across tenants | AAD includes workspace, id, type, version                                               | `services/engine/internal/credentials/keyring_test.go` (decrypt with altered associated data fails)                                     |
| T      | Stale worker corrupts state        | Fencing tokens + DB triggers                                                            | `services/engine/internal/itest/reliability_test.go`; resilience `stale-worker-fenced`                                                  |
| T      | Forged queue messages              | Messages carry ids only, are schema-validated, and every action re-checks durable state | `services/engine/internal/itest/reliability_test.go` (`TestPoisonMessagesAreDeadLettered`)                                              |
| D      | Redis loss                         | PostgreSQL source of truth + reconciliation                                             | `tests/resilience/run.mjs` (`redis-message-loss`, `redis-outage`)                                                                       |
| I      | Network exposure of PG/Redis       | Internal Docker network only; TLS required for remote connections (documented)          | `scripts/validate-production-config.sh`; startup refusal in production smoke test                                                       |

### CI/CD & supply chain (TB5)

| Threat                         | Mitigation                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| Compromised third-party action | Actions pinned to full commit SHAs; least-privilege `permissions:`                  |
| Untrusted PR code with secrets | PR workflows get no secrets; no `pull_request_target`                               |
| Vulnerable dependencies        | Lockfiles, Dependabot, `pnpm audit`, `govulncheck`, Trivy, CodeQL; SBOM per release |
| Secret committed to git        | gitleaks in CI; `.gitignore` for env files                                          |
| Tampered images                | Images by digest in production; provenance attestations on release                  |

### Deployment infrastructure

| Threat                                | Mitigation                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| Unsafe defaults in production         | API and engine refuse to start with dev secrets, weak keys, http base URL, demo seeding |
| Container breakout impact             | Non-root users, minimal/distroless images, no Docker socket mounts                      |
| Lost keys → unrecoverable credentials | Key backup and rotation procedure (`docs/operations`)                                   |

## Residual risks (accepted for v1)

1. **External side effects**: retries of idempotent operations, or stale workers, can repeat
   external effects; non-idempotent ambiguous outcomes are surfaced as `OUTCOME_UNKNOWN`, not
   prevented.
2. **Response content**: data returned by external APIs is stored as node output and shown to
   workspace members with payload access. Generic key-based redaction cannot recognise every
   secret embedded in arbitrary responses.
3. **Allow-listed hosts** bypass private-network blocking by design; operators must keep the list
   minimal and use network egress controls as defense in depth.
4. **Key custody**: encryption keys live in API/worker memory and deployment secrets; host
   compromise exposes them. No HSM/KMS integration in v1.
5. **Single host**: availability depends on one machine (ADR-0014).
6. **No MFA/SSO**: password-only authentication.
7. **Admin abuse**: owners/admins can read execution outputs of their workspace by design.
8. No formal third-party security audit has been performed.
