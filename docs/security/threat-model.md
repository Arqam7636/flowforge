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

| STRIDE | Threat                             | Mitigation                                                                                | Verification                                    |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------- |
| S      | Credential stuffing / brute force  | Argon2id; Redis rate limits per IP and per account; uniform failure responses             | API integration tests (rate limit, enumeration) |
| S      | Session theft via XSS              | HttpOnly cookies; strict CSP without inline scripts; outputs rendered as text, never HTML | CSP header test; stored-XSS test                |
| S      | Session fixation                   | New random session on login, password change; old session revoked                         | auth integration tests                          |
| T      | CSRF                               | SameSite=Lax + synchronizer token (HMAC of session) + Origin check on unsafe methods      | CSRF enforcement test                           |
| R      | Repudiation of admin actions       | Audit log of security-relevant mutations with actor, IP, request id                       | audit tests                                     |
| I      | Account enumeration                | Reset-request always 202; login uses dummy hash for unknown users                         | enumeration test                                |
| I      | Cross-workspace data access (IDOR) | Membership guard per route, workspace-scoped queries, composite FKs; 404 for non-members  | generated tenant-isolation suite                |
| E      | Role escalation                    | Central permission matrix; owners only via transfer; admins cannot grant admin            | generated RBAC matrix suite                     |
| D      | Request floods / large bodies      | Global + per-route rate limits; body limits; SSE connection caps                          | 413 / 429 tests                                 |
| T      | SQL injection                      | Parameterized queries only (Drizzle, sqlc); search wildcards escaped                      | injection tests                                 |

### Webhook ingress (TB1)

| STRIDE | Threat            | Mitigation                                                                 | Verification    |
| ------ | ----------------- | -------------------------------------------------------------------------- | --------------- |
| S      | Forged requests   | HMAC-SHA256 over raw body, constant-time compare, secret encrypted at rest | signature tests |
| T      | Replay            | ±300 s timestamp window + unique delivery key                              | replay tests    |
| I      | Secret disclosure | Secret shown once; generic 401 responses                                   | tests           |
| D      | Flooding          | Per-endpoint and per-IP rate limits; body size limit; asynchronous 202     | tests           |

### Worker execution & outbound requests (TB4)

| STRIDE | Threat                                  | Mitigation                                                                                                    | Verification             |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------ |
| E      | Code execution via workflow definitions | No user code: declarative expressions, closed operation set (ADR-0013)                                        | fixture + fuzz tests     |
| I/E    | SSRF to metadata/internal services      | Dial-time IP validation, redirects disabled, scheme allowlist, exact-host allowlist (ADR-0012)                | real-dial SSRF tests     |
| I      | DNS rebinding                           | Connect only to the address that was validated                                                                | rebinding test           |
| D      | Slow/huge responses                     | Connect/header/overall timeouts; response size cap                                                            | handler tests            |
| D      | Resource exhaustion                     | Bounded worker pool; per-execution, per-workspace and global limits enforced in PostgreSQL                    | engine integration tests |
| I      | Secret leakage via outputs/logs         | Credentials injected only into outgoing requests; log/event redaction; HTTP node never echoes request headers | leakage tests            |

### Data stores (TB3)

| STRIDE | Threat                             | Mitigation                                                                              | Verification                 |
| ------ | ---------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------- |
| I      | Database dump reveals secrets      | AES-256-GCM with AAD binding; session/reset tokens stored as SHA-256                    | crypto fixture tests         |
| T      | Ciphertext swapping across tenants | AAD includes workspace, id, type, version                                               | tamper test                  |
| T      | Stale worker corrupts state        | Fencing tokens + DB triggers                                                            | stale-worker tests           |
| T      | Forged queue messages              | Messages carry ids only, are schema-validated, and every action re-checks durable state | poison-message tests         |
| D      | Redis loss                         | PostgreSQL source of truth + reconciliation                                             | Redis-loss resilience test   |
| I      | Network exposure of PG/Redis       | Internal Docker network only; TLS required for remote connections (documented)          | production config validation |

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
