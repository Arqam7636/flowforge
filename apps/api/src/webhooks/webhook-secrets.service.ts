import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { webhookSecretAad, type Keyring } from '../common/crypto.js';
import { KEYRING } from '../common/keyring.provider.js';
import { DatabaseService, type Executor } from '../db/database.service.js';
import { webhookEndpoints } from '../db/schema.js';

export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString('base64url')}`;

/**
 * Webhook signing secrets are stored encrypted (they must be recoverable to verify HMACs) and are
 * revealed exactly once: when the endpoint is created or the secret is rotated.
 */
@Injectable()
export class WebhookSecretsService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  url(endpointId: string): string {
    return `${this.config.PUBLIC_BASE_URL.replace(/\/$/, '')}/api/v1/hooks/${endpointId}`;
  }

  seal(workspaceId: string, endpointId: string, version: number, secret: string) {
    return this.keyring.encrypt(secret, webhookSecretAad(workspaceId, endpointId, version));
  }

  reveal(row: {
    workspaceId: string;
    id: string;
    secretVersion: number;
    secretKeyId: string;
    secretNonce: Buffer;
    secretCiphertext: Buffer;
  }): string {
    return this.keyring
      .decrypt(
        { keyId: row.secretKeyId, nonce: row.secretNonce, ciphertext: row.secretCiphertext },
        webhookSecretAad(row.workspaceId, row.id, row.secretVersion),
      )
      .toString('utf8');
  }

  /** Called inside the publish transaction. Returns the new secret only when an endpoint was created. */
  async syncForPublish(
    tx: Executor,
    workspaceId: string,
    workflowId: string,
    hasWebhookTrigger: boolean,
  ) {
    const [existing] = await tx
      .select({ id: webhookEndpoints.id })
      .from(webhookEndpoints)
      .where(
        and(
          eq(webhookEndpoints.workflowId, workflowId),
          eq(webhookEndpoints.workspaceId, workspaceId),
        ),
      );
    if (!hasWebhookTrigger) {
      if (existing)
        await tx
          .update(webhookEndpoints)
          .set({ enabled: false, updatedAt: sql`now()` })
          .where(eq(webhookEndpoints.id, existing.id));
      return null;
    }
    if (existing) {
      await tx
        .update(webhookEndpoints)
        .set({ enabled: true, updatedAt: sql`now()` })
        .where(eq(webhookEndpoints.id, existing.id));
      return null;
    }
    const id = (await tx.execute(sql`SELECT uuidv7() AS id`)).rows[0]!.id as string;
    const secret = newWebhookSecret();
    const sealed = this.seal(workspaceId, id, 1, secret);
    await tx.insert(webhookEndpoints).values({
      id,
      workspaceId,
      workflowId,
      secretKeyId: sealed.keyId,
      secretNonce: sealed.nonce,
      secretCiphertext: sealed.ciphertext,
      secretVersion: 1,
    });
    return { id, url: this.url(id), secret };
  }
}
