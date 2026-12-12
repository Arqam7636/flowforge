import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService } from '../common/audit.service.js';
import { credentialAad, type Keyring } from '../common/crypto.js';
import { demoRestricted } from '../common/demo.js';
import { iso, isoOrNull, userRef } from '../common/format.js';
import { problems } from '../common/problem.js';
import type { AuthContext, MembershipContext } from '../common/request-context.js';
import { KEYRING } from '../common/keyring.provider.js';
import { DatabaseService, type Executor } from '../db/database.service.js';

type CredentialData = { type: 'http_bearer' | 'api_key' | 'http_basic' | 'smtp' } & Record<
  string,
  unknown
>;
type Row = Record<string, unknown>;

const pgCode = (err: unknown) =>
  (err as { code?: string }).code ?? (err as { cause?: { code?: string } }).cause?.code;

/** The plaintext payload stored for each type (docs/security/credential-encryption.md). */
export function credentialPayload(data: CredentialData): Record<string, unknown> {
  const { type: _type, ...rest } = data;
  return rest;
}

/**
 * Credential metadata API. Secret material is encrypted here and decrypted only by workers; no
 * method in this service returns or logs plaintext.
 */
@Injectable()
export class CredentialsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private async fetch(
    workspaceId: string,
    id?: string,
    executor: Executor = this.database.db,
  ): Promise<Row[]> {
    return (
      await executor.execute(sql`SELECT c.id, c.name, c.type, c.version, c.created_at, c.updated_at, c.last_used_at, c.revoked_at,
          u.id AS uid, u.email, u.display_name,
          (SELECT count(*)::int FROM workflows w
             JOIN workflow_drafts d ON d.workflow_id = w.id
             LEFT JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.latest_version
            WHERE w.workspace_id = c.workspace_id AND (
              EXISTS (SELECT 1 FROM jsonb_array_elements(d.definition->'nodes') n WHERE n->'config'->>'credentialId' = c.id::text)
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(v.definition->'nodes') n WHERE n->'config'->>'credentialId' = c.id::text))
          ) AS workflow_count
        FROM credentials c LEFT JOIN users u ON u.id = c.created_by
        WHERE c.workspace_id = ${workspaceId} ${id ? sql`AND c.id = ${id}` : sql``}
        ORDER BY c.revoked_at IS NOT NULL, lower(c.name), c.id
        LIMIT 500`)
    ).rows as Row[];
  }

  private map(r: Row) {
    const d = (v: unknown) => (v ? new Date(v as string) : null);
    return {
      id: r.id as string,
      name: r.name as string,
      type: r.type as 'http_bearer',
      version: Number(r.version),
      createdBy: userRef(
        r.uid as string | null,
        r.email as string | null,
        r.display_name as string | null,
      ),
      createdAt: iso(d(r.created_at)!),
      updatedAt: iso(d(r.updated_at)!),
      lastUsedAt: isoOrNull(d(r.last_used_at)),
      revokedAt: isoOrNull(d(r.revoked_at)),
      usage: { workflowCount: Number(r.workflow_count) },
    };
  }

  async list(workspaceId: string) {
    return { items: (await this.fetch(workspaceId)).map((r) => this.map(r)) };
  }

  private async one(workspaceId: string, id: string, executor?: Executor) {
    const [r] = await this.fetch(workspaceId, id, executor);
    if (!r) throw problems.notFound('Credential');
    return this.map(r);
  }

  async create(
    m: MembershipContext,
    auth: AuthContext,
    body: { name: string; data: CredentialData },
    req: FastifyRequest,
  ) {
    if (this.config.demo) throw demoRestricted('Credentials cannot be stored in the public demo.');
    try {
      return await this.database.transaction(async (tx) => {
        const id = (await tx.execute(sql`SELECT uuidv7() AS id`)).rows[0]!.id as string;
        const sealed = this.keyring.encrypt(
          JSON.stringify(credentialPayload(body.data)),
          credentialAad(m.workspaceId, id, body.data.type, 1),
        );
        await tx.execute(sql`INSERT INTO credentials (id, workspace_id, name, type, version, key_id, nonce, ciphertext, created_by)
          VALUES (${id}, ${m.workspaceId}, ${body.name}, ${body.data.type}, 1, ${sealed.keyId}, ${sealed.nonce}, ${sealed.ciphertext}, ${auth.userId})`);
        await this.audit.record(
          {
            workspaceId: m.workspaceId,
            action: 'credential.created',
            targetType: 'credential',
            targetId: id,
            metadata: { type: body.data.type },
          },
          req,
          tx,
        );
        return this.one(m.workspaceId, id, tx);
      });
    } catch (err) {
      if (pgCode(err) === '23505')
        throw problems.conflict(
          'credential-name-taken',
          'A credential with this name already exists.',
        );
      throw err;
    }
  }

  async update(
    m: MembershipContext,
    id: string,
    body: { name?: string; data?: CredentialData },
    req: FastifyRequest,
  ) {
    if (this.config.demo) throw demoRestricted('Credentials cannot be stored in the public demo.');
    try {
      return await this.database.transaction(async (tx) => {
        const r = (
          await tx.execute(
            sql`SELECT type, version, revoked_at FROM credentials WHERE workspace_id = ${m.workspaceId} AND id = ${id} FOR UPDATE`,
          )
        ).rows[0] as { type: string; version: number; revoked_at: unknown } | undefined;
        if (!r) throw problems.notFound('Credential');
        if (r.revoked_at)
          throw problems.conflict('credential-revoked', 'Revoked credentials cannot be changed.');
        if (body.data && body.data.type !== r.type)
          throw problems.badRequest('The credential type cannot be changed.');
        if (body.name !== undefined) {
          await tx.execute(
            sql`UPDATE credentials SET name = ${body.name}, updated_at = now() WHERE id = ${id}`,
          );
        }
        if (body.data) {
          // New version ⇒ new associated data, so old ciphertext can never be swapped back in.
          const version = r.version + 1;
          const sealed = this.keyring.encrypt(
            JSON.stringify(credentialPayload(body.data)),
            credentialAad(m.workspaceId, id, r.type, version),
          );
          await tx.execute(sql`UPDATE credentials SET version = ${version}, key_id = ${sealed.keyId}, nonce = ${sealed.nonce},
              ciphertext = ${sealed.ciphertext}, updated_at = now() WHERE id = ${id}`);
        }
        await this.audit.record(
          {
            workspaceId: m.workspaceId,
            action: 'credential.updated',
            targetType: 'credential',
            targetId: id,
            metadata: { renamed: body.name !== undefined, secretReplaced: body.data !== undefined },
          },
          req,
          tx,
        );
        return this.one(m.workspaceId, id, tx);
      });
    } catch (err) {
      if (pgCode(err) === '23505')
        throw problems.conflict(
          'credential-name-taken',
          'A credential with this name already exists.',
        );
      throw err;
    }
  }

  /**
   * Revocation is permanent. The secret is destroyed by re-sealing a tombstone under a new
   * version, so even a later key compromise cannot recover the revoked value.
   */
  async revoke(m: MembershipContext, id: string, req: FastifyRequest) {
    return this.database.transaction(async (tx) => {
      const r = (
        await tx.execute(
          sql`SELECT type, version, revoked_at FROM credentials WHERE workspace_id = ${m.workspaceId} AND id = ${id} FOR UPDATE`,
        )
      ).rows[0] as { type: string; version: number; revoked_at: unknown } | undefined;
      if (!r) throw problems.notFound('Credential');
      if (!r.revoked_at) {
        const version = r.version + 1;
        const sealed = this.keyring.encrypt(
          JSON.stringify({ revoked: true }),
          credentialAad(m.workspaceId, id, r.type, version),
        );
        await tx.execute(sql`UPDATE credentials SET revoked_at = now(), version = ${version}, key_id = ${sealed.keyId}, nonce = ${sealed.nonce},
            ciphertext = ${sealed.ciphertext}, updated_at = now() WHERE id = ${id}`);
        await this.audit.record(
          {
            workspaceId: m.workspaceId,
            action: 'credential.revoked',
            targetType: 'credential',
            targetId: id,
          },
          req,
          tx,
        );
      }
      return this.one(m.workspaceId, id, tx);
    });
  }
}
