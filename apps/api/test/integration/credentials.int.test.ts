import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keyring, credentialAad } from '../../src/common/crypto.js';
import { Client, startApp, TEST_KEY, type TestApp } from '../support/harness.js';

const SECRET = 'sk_live_CANARY_7f3a9c1e5b';
let t: TestApp;
let c: Client;
let ws: string;
const responses: string[] = [];

beforeAll(async () => {
  t = await startApp({ LOG_LEVEL: 'trace' }, { captureLogs: true });
  c = new Client(t);
  await c.register();
  ws = c.workspaceId;
  const original = c.request.bind(c);
  c.request = async (...args) => {
    const res = await original(...args);
    responses.push(res.body, JSON.stringify(res.headers));
    return res;
  };
});
afterAll(() => t.close());

describe('credentials', () => {
  it('encrypts at rest with AAD binding and never returns plaintext', async () => {
    const created = await c.post(`/api/v1/workspaces/${ws}/credentials`, {
      name: 'Stripe',
      data: { type: 'http_bearer', token: SECRET },
    });
    expect(created.statusCode).toBe(201);
    const cred = created.json();
    expect(cred).toMatchObject({
      name: 'Stripe',
      type: 'http_bearer',
      version: 1,
      revokedAt: null,
      usage: { workflowCount: 0 },
    });
    const row = (
      await t.db.query('SELECT key_id, nonce, ciphertext FROM credentials WHERE id = $1', [cred.id])
    ).rows[0];
    expect(row.key_id).toBe('test');
    expect(row.ciphertext.toString('latin1')).not.toContain(SECRET);
    const keyring = new Keyring([{ id: 'test', key: Buffer.from(TEST_KEY, 'base64') }], 'test');
    const sealed = { keyId: row.key_id, nonce: row.nonce, ciphertext: row.ciphertext };
    expect(
      JSON.parse(keyring.decrypt(sealed, credentialAad(ws, cred.id, 'http_bearer', 1)).toString()),
    ).toEqual({ token: SECRET });
    // Moving the ciphertext to another workspace's row makes it undecryptable.
    expect(() =>
      keyring.decrypt(
        sealed,
        credentialAad('00000000-0000-7000-8000-000000000000', cred.id, 'http_bearer', 1),
      ),
    ).toThrow();
  });

  it('versions secret replacement, enforces type and unique names, counts usage', async () => {
    const cred = (
      await c.post(`/api/v1/workspaces/${ws}/credentials`, {
        name: 'Basic',
        data: { type: 'http_basic', username: 'u', password: `${SECRET}-2` },
      })
    ).json();
    const updated = await c.patch(`/api/v1/workspaces/${ws}/credentials/${cred.id}`, {
      data: { type: 'http_basic', username: 'u', password: `${SECRET}-3` },
    });
    expect(updated.json().version).toBe(2);
    expect(
      (
        await c.patch(`/api/v1/workspaces/${ws}/credentials/${cred.id}`, {
          data: { type: 'http_bearer', token: 'x' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await c.post(`/api/v1/workspaces/${ws}/credentials`, {
          name: 'basic',
          data: { type: 'api_key', key: 'x' },
        })
      ).json().code,
    ).toBe('credential-name-taken');
    const wf = (
      await c.post(`/api/v1/workspaces/${ws}/workflows`, {
        name: 'uses cred',
        definition: {
          schemaVersion: 1,
          nodes: [
            { id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} },
            {
              id: 'call',
              type: 'http_request',
              typeVersion: 1,
              config: { method: 'GET', url: 'http://fixtures:8085/a', credentialId: cred.id },
            },
          ],
          edges: [
            {
              id: 'e1',
              source: 'trigger',
              target: 'call',
              sourceHandle: 'out',
              targetHandle: 'in',
            },
          ],
        },
      })
    ).json();
    expect(wf.id).toBeDefined();
    const listed = (await c.get(`/api/v1/workspaces/${ws}/credentials`))
      .json()
      .items.find((x: { id: string }) => x.id === cred.id);
    expect(listed.usage.workflowCount).toBe(1);
  });

  it('revocation destroys the secret and is permanent', async () => {
    const cred = (
      await c.post(`/api/v1/workspaces/${ws}/credentials`, {
        name: 'Temp',
        data: { type: 'api_key', key: `${SECRET}-4` },
      })
    ).json();
    const revoked = await c.post(`/api/v1/workspaces/${ws}/credentials/${cred.id}/revoke`);
    expect(revoked.json().revokedAt).not.toBeNull();
    const row = (
      await t.db.query('SELECT version, key_id, nonce, ciphertext FROM credentials WHERE id = $1', [
        cred.id,
      ])
    ).rows[0];
    const keyring = new Keyring([{ id: 'test', key: Buffer.from(TEST_KEY, 'base64') }], 'test');
    const plain = keyring
      .decrypt(
        { keyId: row.key_id, nonce: row.nonce, ciphertext: row.ciphertext },
        credentialAad(ws, cred.id, 'api_key', row.version),
      )
      .toString();
    expect(plain).toBe('{"revoked":true}');
    expect(
      (await c.patch(`/api/v1/workspaces/${ws}/credentials/${cred.id}`, { name: 'again' })).json()
        .code,
    ).toBe('credential-revoked');
    // A new credential may reuse the name of a revoked one.
    expect(
      (
        await c.post(`/api/v1/workspaces/${ws}/credentials`, {
          name: 'Temp',
          data: { type: 'api_key', key: 'k' },
        })
      ).statusCode,
    ).toBe(201);
  });

  it('developers can read metadata but not manage; viewers cannot read', async () => {
    for (const role of ['developer', 'viewer'] as const) {
      const u = new Client(t);
      const me = await u.register();
      await t.db.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
        [ws, me.user.id, role],
      );
      expect((await u.get(`/api/v1/workspaces/${ws}/credentials`)).statusCode).toBe(
        role === 'developer' ? 200 : 403,
      );
      expect(
        (
          await u.post(`/api/v1/workspaces/${ws}/credentials`, {
            name: 'x',
            data: { type: 'api_key', key: 'k' },
          })
        ).statusCode,
      ).toBe(403);
    }
  });

  it('never leaks the plaintext into responses, logs or audit records', async () => {
    await c.get(`/api/v1/workspaces/${ws}/credentials`);
    await c.get(`/api/v1/workspaces/${ws}/audit-logs`);
    expect(responses.join('\n')).not.toContain('CANARY');
    expect(t.logs.length).toBeGreaterThan(0);
    expect(t.logs.join('\n')).not.toContain('CANARY');
    const audit = await t.db.query(
      `SELECT metadata::text AS m FROM audit_logs WHERE workspace_id = $1`,
      [ws],
    );
    expect(audit.rows.map((r) => r.m).join()).not.toContain('CANARY');
    expect(t.logs.join('\n')).not.toMatch(/ff_session=|x-csrf-token/i);
  });
});
