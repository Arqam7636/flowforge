# Credential and webhook-secret encryption (normative)

## Keyring

- `FLOWFORGE_ENCRYPTION_KEYS` — comma-separated `keyId:base64(32 random bytes)` entries, e.g.
  `k2026a:Zm9v…,k2025b:YmFy…`. `keyId` matches `^[A-Za-z0-9_-]{1,32}$`.
- `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID` — the key used for **new** encryptions. All listed keys
  remain usable for decryption, which is what makes rotation possible.
- Both the API (encrypts on write, decrypts webhook secrets for HMAC verification) and the
  worker (decrypts credentials immediately before use) load the same keyring from deployment
  secrets. Production startup fails if the keyring is missing, a key is not exactly 32 bytes,
  the active key id is not in the ring, or a key equals the published development key.

## Format

AES-256-GCM, 96-bit random nonce per encryption (`crypto.randomBytes(12)` / `crypto/rand`),
128-bit tag. Stored columns: `key_id`, `nonce` (12 bytes), `ciphertext` (ciphertext ‖ tag).

Associated data (UTF-8, `|`-separated) binds the ciphertext to its row so that copying it to
another workspace, credential, type or version makes decryption fail:

| Secret                 | Associated data                                                             |
| ---------------------- | --------------------------------------------------------------------------- |
| Credential             | `flowforge.credential.v1\|<workspaceId>\|<credentialId>\|<type>\|<version>` |
| Webhook signing secret | `flowforge.webhook-secret.v1\|<workspaceId>\|<endpointId>\|<secretVersion>` |

Updating a credential increments `version` and re-encrypts with the active key.

## Plaintext payloads (JSON)

| Type          | Payload                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| `http_bearer` | `{"token": string}`                                                                                     |
| `api_key`     | `{"key": string}` (placement is configured on the HTTP node)                                            |
| `http_basic`  | `{"username": string, "password": string}`                                                              |
| `smtp`        | `{"host": string, "port": int, "secure": bool, "username": string, "password": string, "from": string}` |

## Rotation

1. Add a new key to `FLOWFORGE_ENCRYPTION_KEYS` (keep the old ones) and deploy API + workers.
2. Set `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID` to the new key and deploy.
3. Run `pnpm --filter @flowforge/api credentials:reencrypt` to re-encrypt rows still on old
   keys (each row re-encrypted with its own associated data, in a transaction per row).
4. Remove the old key once `SELECT count(*) FROM credentials WHERE key_id = '<old>'` (and the
   same for `webhook_endpoints.secret_key_id`) returns 0.

## Webhook signatures

Senders compute `HMAC-SHA256(secret, "<unix-seconds>.<raw request body>")` and send:

```
X-FlowForge-Signature: t=<unix-seconds>,v1=<lowercase hex digest>
```

The API verifies against the **raw** body bytes with a constant-time comparison, rejects
timestamps more than 300 s from server time, and records the delivery key (the sender's
`Idempotency-Key` header when present, otherwise the `v1` signature) in `webhook_deliveries`
so a replayed request cannot start a second execution. Secrets have the form
`ffwh_<base64url(32 bytes)>` and are shown once, at creation or rotation. The prefix is
FlowForge-specific on purpose: it does not collide with other vendors' secret formats (for example
Stripe's `whsec_`), so secret scanners attribute a leaked value correctly. It is informational only:
the whole string is the HMAC key, so secrets issued with the former `whsec_` prefix keep working.
