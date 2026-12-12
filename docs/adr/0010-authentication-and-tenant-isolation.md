# ADR-0010: Server-side sessions and workspace tenant isolation

## Context

A browser-first product with multiple workspaces per user and four roles.

## Decision

- Server-side sessions in PostgreSQL (SHA-256 of a 256-bit token), HttpOnly SameSite=Lax cookie
  (`__Host-` prefixed and Secure in production), idle + absolute expiry, rotation on login and
  password change, revocation lists. Argon2id password hashing. CSRF: synchronizer token
  (HMAC of the session id) in `X-CSRF-Token` plus Origin checks on unsafe methods.
- Authorization: one permission matrix (`packages/contracts/src/permissions.ts`); every
  workspace route declares a permission; a guard resolves membership from the path and returns
  404 to non-members (no existence oracle) and 403 to members lacking permission. Every query
  filters by the authorized `workspace_id`, and composite foreign keys keep child rows in the
  same workspace as their parent.

## Alternatives considered

JWTs (revocation is hard; no benefit for a same-origin SPA); third-party auth providers
(mandatory paid dependency, out of scope).

## Consequences

Generated tests iterate every route × role and every resource type across workspaces.

## Known limitations

No SSO/MFA in v1.
