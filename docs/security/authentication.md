# Authentication, sessions and CSRF

Implementation: `apps/api/src/auth/*`, `apps/api/src/common/crypto.ts`.

## Passwords

- **Argon2id** (`argon2` 0.45.2). The default is the OWASP Password Storage Cheat Sheet
  minimum: **m = 19456 KiB, t = 2, p = 1**. Operators can raise these with `ARGON2_*`; config
  validation rejects lower values. Each hash encodes its own parameters, and older hashes are
  upgraded on the next successful login (`needsRehash`).
- Measured cost of one hash at the defaults (10-run average): **11.5 ms** on an Apple M3 Pro
  (Node 24.24.0, macOS) and **17.7 ms** inside the `node:24.24.0-alpine3.24` API image on the
  same host. Each concurrent verification uses about 19 MiB of memory. We keep the minimum
  because the authentication rate limits (below) are what bound online guessing. Operators with
  more memory headroom should raise `ARGON2_MEMORY_KIB`.
- Password policy: 12–256 characters, with no composition rules (NIST SP 800-63B).

## Sessions

- A session token is 32 random bytes (base64url) held only in the cookie. The database stores
  `SHA-256(token)`, so a read-only database leak does not yield usable sessions.
- Cookie `ff_session` is `HttpOnly; SameSite=Lax; Path=/`. In production it becomes
  `__Host-ff_session` with `Secure` and no `Domain` attribute.
- Idle timeout is 12 h (sliding; `last_seen_at` is written at most once a minute). The
  absolute lifetime is 7 d.
- Rotation:
  - Login and registration always issue a new token and revoke any session cookie presented
    with the request.
  - Changing the password revokes every session and issues a new one.
  - A password reset revokes every session.
  - Transferring ownership rotates the former owner's session, because their privileges shrink.
  - Role changes need no rotation: roles are read from the database on every request, not
    cached in the session.
- Logout revokes the session server-side. Users can list and revoke their own sessions.
  Long-lived SSE streams re-check their session periodically and close when it is revoked.

## CSRF

- Every unsafe request (POST, PUT, PATCH, DELETE) on a session route must send
  `X-CSRF-Token = base64url(HMAC-SHA256(SESSION_SECRET, "csrf|" + sessionId))`. The token comes
  from `/auth/me` and the login response. It is bound to the session, so another user's token is
  rejected, and comparison is constant-time.
- When an unsafe request carries `Origin` (or, failing that, `Referer`), it must match
  `PUBLIC_BASE_URL` or `CORS_ALLOWED_ORIGINS`. This also protects the public routes (login,
  register, reset) against login CSRF. `Origin: null` is rejected.
- `SameSite=Lax` adds a third layer. Webhook ingress is exempt because it authenticates by HMAC
  signature, not by cookie.

## Account enumeration

- **Login:** unknown email and wrong password return the same 401 body
  (`invalid-credentials`), and both run exactly one Argon2 verification. Unknown users are
  verified against a dummy hash, so timing matches.
- **Password reset request:** always `202` with an empty body. The email is sent asynchronously
  (not awaited), so SMTP latency does not reveal whether an account exists.
- **Registration:** an address that is already registered returns `409 email-unavailable`.
  - **Trade-off:** registration has to tell the caller something, so this endpoint unavoidably
    reveals that an account exists.
  - **Alternative we rejected:** always returning 202 and emailing the owner, then making the
    user wait for an email. That would break the "register and start using it" flow and the demo
    guest flow.
  - **Mitigation:** the endpoint shares the per-IP authentication rate limit (20 per 15 min by
    default). Login and reset — the endpoints an attacker would use to confirm a hit —
    reveal nothing.

## Rate limits

Every limit is enforced in Redis, so it applies across all API replicas:

| Scope                                               | Default                         |
| --------------------------------------------------- | ------------------------------- |
| Global, per IP                                      | 600/min (`@fastify/rate-limit`) |
| Authentication, per IP                              | 20 per 15 min                   |
| Authentication, per email                           | 10 per 15 min                   |
| Webhooks, per endpoint                              | 120/min                         |
| Webhooks, per IP                                    | 240/min                         |
| Invitations, per workspace                          | 30/h                            |
| Execution creation (manual + re-run), per workspace | 120/min                         |

All limits fail open if Redis is unavailable, and a warning is logged. Reasoning: Argon2 cost
still bounds guessing speed, and failing closed would turn a cache outage into a complete login
outage.

## Password reset

- The token is 32 random bytes; only its SHA-256 is stored.
- It is valid for 30 minutes and works once. Single use is enforced by a conditional `UPDATE …
WHERE used_at IS NULL`, so it holds even under concurrent submissions.
- Requesting a new link invalidates the older ones.
- In development, links go to Mailpit; tests capture them in memory. Production requires
  `SMTP_URL`. Tokens are never logged.
