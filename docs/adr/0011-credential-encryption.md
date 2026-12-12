# ADR-0011: Credential encryption with AES-256-GCM and bound associated data

## Decision

Credentials and webhook secrets are encrypted at rest with AES-256-GCM, random 96-bit nonces,
versioned key ids from a deployment keyring, and associated data binding ciphertext to
workspace, record id, type and version (`docs/security/credential-encryption.md`). Workflows
store credential **references** only. Workers decrypt immediately before use; plaintext never
appears in responses, logs, events, exports or queue messages.

## Alternatives considered

Database-level encryption (pgcrypto — keys in SQL statements/logs); KMS/Vault (excellent, but a
mandatory external dependency; the keyring interface allows adding it later).

## Consequences

Key rotation is a documented, online procedure; a cross-language fixture proves TS-encrypted
values decrypt in Go.

## Known limitations

Keys reside in process memory of API and workers; a compromised host exposes them.
