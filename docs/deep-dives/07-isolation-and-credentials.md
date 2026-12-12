# 07 — Workspace isolation and credential security

> Two multi-tenant questions with one answer — make the boundary structural. Every tenant query
> is keyed by a workspace id that comes from an authorization check, never from the request body.
> Every secret is bound by cryptography to the row it belongs to.

Specs: [`credential-encryption.md`](../security/credential-encryption.md) (normative),
[`threat-model.md`](../security/threat-model.md), [`authentication.md`](../security/authentication.md).
Decisions: [ADR-0010](../adr/0010-authentication-and-tenant-isolation.md),
[ADR-0011](../adr/0011-credential-encryption.md).

## The problem

A workspace owns workflows, versions, executions with their inputs and outputs, credentials,
schedules and webhook endpoints. The classic multi-tenant bug is an IDOR: `GET
/workspaces/A/executions/<id of an execution in B>` returning B's data because the handler loaded
the execution by id and checked membership of A. A second class of bugs leaks secrets: an API
token stored in plaintext, echoed in a response, written to a log, or copied by a database user
from one tenant's row into another's.

## Isolation design

```mermaid
flowchart LR
    req[request /workspaces/:ws/...] --> g{AuthGuard}
    g -->|no session| e401[401]
    g -->|unsafe method: bad Origin or CSRF| e403a[403]
    g -->|not a member of :ws| e404[404 Workspace not found]
    g -->|member, role lacks permission| e403[403 forbidden]
    g -->|allowed| svc[service: every query<br/>WHERE workspace_id = m.workspaceId]
    svc --> db[(composite FKs<br/>workspace_id, id)]
```

### One guard, one matrix

[`AuthGuard`](../../apps/api/src/auth/auth.guard.ts) is a global NestJS guard. Each route is
declared once in [`packages/contracts/src/routes.ts`](../../packages/contracts/src/routes.ts)
with its `auth` mode and `permission`; the guard reads that contract, never per-controller
decorators. For workspace routes:

```ts
if (!workspaceId || !UUID.test(workspaceId)) throw problems.notFound('Workspace');
const [member] = await this.database.db
  .select({ role: workspaceMembers.role })
  .from(workspaceMembers)
  .where(
    and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, auth.userId)),
  )
  .limit(1);
if (!member) throw problems.notFound('Workspace');
req.membership = { workspaceId, role: member.role as Role };
if (route.permission && !hasPermission(member.role as Role, route.permission))
  throw problems.forbidden();
```

Three properties follow:

- **404, not 403, for non-members.** A guessed workspace id gives no signal about whether the
  workspace exists. 403 is reserved for members whose role lacks a permission.
- **The workspace id comes from the path and the membership row.** `req.membership` is the only
  source services use (`MembershipContext`); request bodies never carry a workspace id.
- **One permission matrix.** [`PERMISSIONS`](../../packages/contracts/src/permissions.ts) maps each
  of 21 permissions to roles:

```ts
export const PERMISSIONS = {
  'workspace.read': ['owner', 'admin', 'developer', 'viewer'],
  'workspace.update': ['owner', 'admin'],
  'workspace.transfer_ownership': ['owner'],
  'members.read': ['owner', 'admin', 'developer', 'viewer'],
  'members.manage': ['owner', 'admin'],
  'invitations.manage': ['owner', 'admin'],
  'workflows.read': ['owner', 'admin', 'developer', 'viewer'],
  'workflows.write': ['owner', 'admin', 'developer'],
```

The web app imports the same matrix only to hide controls; it is not an authorization boundary
(AGENTS.md invariant 7). Role changes are constrained separately: `assignableRoles` lets owners
grant admin/developer/viewer and admins grant developer/viewer, owner changes only happen through
ownership transfer, and the partial unique index `workspace_members_single_owner` in
[`00001_identity_and_workspaces.sql`](../../database/migrations/00001_identity_and_workspaces.sql)
enforces exactly one owner.

Payload visibility is a separate permission: viewers can read execution history, but
`executions.read_payloads` (owner, admin, developer) gates `trigger_input` and node outputs in
`ExecutionsService` ([`executions.service.ts`](../../apps/api/src/executions/executions.service.ts)).

### Workspace-scoped queries

Membership in workspace A is necessary but not sufficient: a resource id from workspace B must
also be invisible. Every service query filters by the authorized workspace id, e.g.
`ExecutionsService.nodes` selects `… FROM node_executions WHERE execution_id = $1 AND
workspace_id = $2`, and `CredentialsService.fetch` uses `WHERE c.workspace_id = ${workspaceId}`.
A foreign id therefore yields "not found" — the same 404 as a random UUID.

### Composite foreign keys

The schema makes cross-tenant references impossible to _store_, not just to read. Parent tables
expose `UNIQUE (workspace_id, id)` (`workflows_workspace_id_key`, `workflow_versions_workspace_id_key`,
`credentials_workspace_id_key`, `executions_workspace_id_key`), and children reference the pair:

```sql
FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id) ON DELETE CASCADE,
FOREIGN KEY (workspace_id, workflow_version_id) REFERENCES workflow_versions (workspace_id, id) ON DELETE CASCADE,
```

An execution cannot point at a workflow version of another workspace even through a buggy query;
the same pattern links drafts, versions, schedules and webhook endpoints to their workflow
([`00002_workflows_and_resources.sql`](../../database/migrations/00002_workflows_and_resources.sql)),
and node executions to their execution. Denormalised `workspace_id` columns on
`node_executions` and `execution_events` keep the engine's per-workspace counts and the API's
scoped reads index-friendly.

### The engine side

The engine has no user context; it trusts only identifiers in queue messages and re-reads
everything else. `GetVersionDefinition` requires both the version id and the execution's
workspace id, and credential lookups are scoped the same way (below). Execution limits are per
workspace (`max_concurrent_executions`, `ENGINE_WORKSPACE_MAX_RUNNING_NODES`), so one tenant
cannot starve the others of worker slots.

## Credential design

### Encryption at rest

The API encrypts on write with the active key; only the worker decrypts for use. Format
(`Keyring.encrypt` in [`crypto.ts`](../../apps/api/src/common/crypto.ts)):

```ts
encrypt(plaintext: Buffer | string, aad: string): Sealed {
  const key = this.keys.get(this.activeKeyId)!;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { keyId: this.activeKeyId, nonce, ciphertext: ct };
}
```

AES-256-GCM, a fresh 96-bit random nonce per encryption, ciphertext‖tag stored with `key_id` and
`nonce` (the table checks `octet_length(nonce) = 12` and a well-formed `key_id`). The associated
data binds the ciphertext to its row:

```go
// CredentialAAD binds a credential ciphertext to its row.
func CredentialAAD(workspaceID, credentialID, typ string, version int32) string {
    return fmt.Sprintf("flowforge.credential.v1|%s|%s|%s|%d", workspaceID, credentialID, typ, version)
}
```

Copy a ciphertext into another workspace's row, another credential, another type or an older
version, and GCM authentication fails. Updating a secret increments `version`
(`CredentialsService.update`), so an old ciphertext cannot be swapped back in. Revocation re-seals
the tombstone `{"revoked":true}` under a new version, destroying the secret rather than merely
flagging it (`CredentialsService.revoke`).

### Where decryption happens

`CredentialStore.Resolve` in [`credentials.go`](../../services/engine/internal/execution/credentials.go)
is called by the HTTP and email handlers at the moment they build a request:

```go
q := s.DB.Queries()
row, err := q.GetActiveCredential(ctx, dbq.GetActiveCredentialParams{ID: credentialID, WorkspaceID: workspaceID})
if err != nil {
    return nil, fmt.Errorf("credential unavailable")
}
aad := credentials.CredentialAAD(workspaceID.String(), row.ID.String(), row.Type, row.Version)
pt, err := s.Keyring.Decrypt(row.KeyID, row.Nonce, row.Ciphertext, aad)
if err != nil {
    return nil, err
}
```

`GetActiveCredential` filters `id = $1 AND workspace_id = $2 AND revoked_at IS NULL`, where the
workspace is the _execution's_, not anything from the workflow definition. A credential id copied
from another workspace's export is indistinguishable from a missing one, and every failure surfaces
as the same permanent node error `credential-unavailable`. `Keyring.Decrypt` returns a single
`ErrDecrypt` for unknown keys, bad nonces and authentication failures. The plaintext is placed
only into the outgoing request (`Authorization`, basic auth, an API-key header or query parameter,
or SMTP auth in `applyCredential` and `smtpFromCredential`). It is never added to the expression
scope (`Worker.buildRequest` builds the scope from the trigger, ancestor outputs and variables
only), so `{{ … }}` templates cannot read it.

Two exceptions to "only the worker decrypts" exist by design and are documented in
[`credential-encryption.md`](../security/credential-encryption.md): the API decrypts _webhook
signing secrets_ to verify HMACs, and the re-encryption CLI
([`reencrypt-credentials.ts`](../../apps/api/src/cli/reencrypt-credentials.ts)) decrypts and re-seals
rows during key rotation, one row per transaction under `FOR UPDATE SKIP LOCKED`.

### Keyring and rotation

`FLOWFORGE_ENCRYPTION_KEYS` is `keyId:base64(32 bytes)[,…]`; `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID`
selects the key for new encryptions, and every listed key can decrypt. Both sides parse it
strictly (`parseKeyring` in [`config.ts`](../../apps/api/src/config/config.ts), `ParseKeyring` in
[`keyring.go`](../../services/engine/internal/credentials/keyring.go)): exact 32-byte keys, valid
ids, no duplicates, active key present. In `production` and `demo` both refuse published
development keys, and the API additionally rejects keys with fewer than 8 distinct byte values.
Rotation: add the new key everywhere, switch the active id, run `credentials:reencrypt`, and remove
the old key when no `credentials.key_id` or `webhook_endpoints.secret_key_id` still uses it.

### Redaction

Secrets must also stay out of logs and outputs produced by _other_ code paths:

- API logs use a minimal request serializer (id, method, path without query) plus pino `redact`
  paths for cookies, authorization, CSRF and signature headers, `*.password`, `*.token`,
  `*.secret`, `*.data`, `*.key`, `*.ciphertext` ([`logging.ts`](../../apps/api/src/observability/logging.ts)).
- Credential API responses contain metadata only; the contract's response schema strips unknown
  keys (`ContractSerializerInterceptor` in [`serialize.interceptor.ts`](../../apps/api/src/common/serialize.interceptor.ts)).
- The `log` node redacts values under sensitive-looking keys and bounds output (`Redact` in
  [`pure.go`](../../services/engine/internal/nodes/pure.go)); the HTTP node copies only seven
  response headers into its output and never echoes request headers.
- Engine errors are sanitized codes and messages; queue messages and outbox rows carry ids only.

## Failure scenarios

1. **Mallory guesses an execution id of Alice's workspace.** Through her own workspace path she
   gets 404 (scoped query); through Alice's workspace path she gets 404 (no membership).
2. **A DBA copies a ciphertext between rows.** Decryption fails the AAD check; the node fails with
   `credential-unavailable`; no plaintext is exposed.
3. **A workflow exported from workspace A is imported into B with A's `credentialId`.** The worker's
   lookup is scoped to B; the node fails permanently.
4. **Key rotation interrupted halfway.** Rows on the old key still decrypt because the old key is
   still in the ring; rerunning the CLI resumes, since it selects `key_id <> active`.
5. **A viewer opens an execution.** History and states are visible; `triggerInput` and node
   outputs are withheld.

## What is not protected

From the threat model's accepted residual risks: data returned by external APIs is stored as node
output and visible to members with payload access, and key-based redaction cannot recognise
every secret inside arbitrary responses; keys live in API and worker memory and deployment
secrets, with no KMS/HSM in v1; owners and admins can read their workspace's outputs by design.

## Trade-offs and alternatives

- **Row-level security** in PostgreSQL would add a second enforcement layer, but the engine's
  cross-tenant scans (reconciler, timers) need to bypass it, and per-request `SET` of tenant ids
  through a pool is error-prone. Composite FKs plus scoped queries plus generated tests were chosen
  instead.
- **Envelope encryption per workspace** (a data key per tenant wrapped by a master key) would allow
  per-tenant crypto-shredding; v1 uses a flat keyring with AAD binding.

## How it is tested

- API integration ([`apps/api/test/integration`](../../apps/api/test/integration)):
  `isolation.int.test.ts` iterates over every workspace-scoped route in the contract and expects
  404 for a foreign workspace path and for guessed resource ids, and checks that list endpoints never
  contain the other workspace's ids; `rbac.int.test.ts` generates one case per route × role from
  `PERMISSIONS` and expects 403 `forbidden` exactly where the matrix denies, plus 401 for every
  session route without a session; `credentials.int.test.ts` covers AAD-bound storage, versioning,
  permanent revocation, role access, and a canary value that must not appear in responses, logs or
  audit metadata.
- API unit: [`crypto.test.ts`](../../apps/api/test/unit/crypto.test.ts) (AAD binding, fresh nonces,
  tamper detection, decrypting after rotation), [`config.test.ts`](../../apps/api/test/unit/config.test.ts).
- Engine: `TestCredentialsAreDecryptedOnlyInWorkerAndNeverLeak` in
  [`triggers_test.go`](../../services/engine/internal/itest/triggers_test.go) scans node outputs,
  errors, events, attempts and outbox rows for the plaintext, checks the ciphertext column, rejects
  cross-workspace and revoked credentials and a ciphertext copied into another row;
  `TestDecryptsNodeProducedFixtures` and `TestAAD` in
  [`keyring_test.go`](../../services/engine/internal/credentials/keyring_test.go) prove Go decrypts
  ciphertexts produced by Node (`tests/fixtures/crypto/aes-gcm.json`).
- End-to-end: [`04-credentials.spec.ts`](../../tests/e2e/specs/04-credentials.spec.ts) and
  [`05-roles.spec.ts`](../../tests/e2e/specs/05-roles.spec.ts) (viewer cannot mutate; another
  workspace is a 404 even with a guessed id).
