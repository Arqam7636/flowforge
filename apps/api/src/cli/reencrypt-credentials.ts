import { sql } from 'drizzle-orm';
import { credentialAad, webhookSecretAad, type Keyring } from '../common/crypto.js';
import { KEYRING } from '../common/keyring.provider.js';
import { DatabaseService } from '../db/database.service.js';
import { cliContext, log } from './context.js';

/**
 * Re-encrypts credentials and webhook secrets still sealed with a non-active key (key rotation
 * step 3, docs/security/credential-encryption.md). Each row is rewritten in its own transaction
 * under a row lock with the same associated data, so the operation is resumable and safe to run
 * while the API and workers are serving traffic.
 */
const { app } = await cliContext();
const db = app.get(DatabaseService);
const keyring = app.get<Keyring>(KEYRING);
let credentials = 0;
let webhooks = 0;
try {
  for (;;) {
    const moved = await db.transaction(async (tx) => {
      const row = (
        await tx.execute(sql`SELECT id, workspace_id, type, version, key_id, nonce, ciphertext FROM credentials
          WHERE key_id <> ${keyring.activeId} ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`)
      ).rows[0] as
        | {
            id: string;
            workspace_id: string;
            type: string;
            version: number;
            key_id: string;
            nonce: Buffer;
            ciphertext: Buffer;
          }
        | undefined;
      if (!row) return false;
      const aad = credentialAad(row.workspace_id, row.id, row.type, row.version);
      const sealed = keyring.encrypt(
        keyring.decrypt({ keyId: row.key_id, nonce: row.nonce, ciphertext: row.ciphertext }, aad),
        aad,
      );
      await tx.execute(
        sql`UPDATE credentials SET key_id = ${sealed.keyId}, nonce = ${sealed.nonce}, ciphertext = ${sealed.ciphertext} WHERE id = ${row.id}`,
      );
      return true;
    });
    if (!moved) break;
    credentials++;
  }
  for (;;) {
    const moved = await db.transaction(async (tx) => {
      const row = (
        await tx.execute(sql`SELECT id, workspace_id, secret_version, secret_key_id, secret_nonce, secret_ciphertext FROM webhook_endpoints
          WHERE secret_key_id <> ${keyring.activeId} ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`)
      ).rows[0] as
        | {
            id: string;
            workspace_id: string;
            secret_version: number;
            secret_key_id: string;
            secret_nonce: Buffer;
            secret_ciphertext: Buffer;
          }
        | undefined;
      if (!row) return false;
      const aad = webhookSecretAad(row.workspace_id, row.id, row.secret_version);
      const sealed = keyring.encrypt(
        keyring.decrypt(
          { keyId: row.secret_key_id, nonce: row.secret_nonce, ciphertext: row.secret_ciphertext },
          aad,
        ),
        aad,
      );
      await tx.execute(
        sql`UPDATE webhook_endpoints SET secret_key_id = ${sealed.keyId}, secret_nonce = ${sealed.nonce}, secret_ciphertext = ${sealed.ciphertext} WHERE id = ${row.id}`,
      );
      return true;
    });
    if (!moved) break;
    webhooks++;
  }
  log(
    `reencrypt: ${credentials} credentials and ${webhooks} webhook secrets now use key "${keyring.activeId}"`,
  );
} finally {
  await app.close();
}
