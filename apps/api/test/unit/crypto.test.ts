import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { signWebhook } from '../../../../docs/api/examples/sign-webhook.mjs';
import {
  constantTimeEqual,
  credentialAad,
  csrfTokenFor,
  DecryptionError,
  Keyring,
  parseSignatureHeader,
  sha256Hex,
  webhookSecretAad,
  webhookSignature,
} from '../../src/common/crypto.js';

interface Fixture {
  key: { id: string; base64: string };
  cases: Array<{ aad: string; nonce: string; ciphertextBase64: string; plaintextUtf8: string }>;
  webhookSignatures: Array<{ secret: string; timestamp: number; body: string; signature: string }>;
}
const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../tests/fixtures/crypto/aes-gcm.json'), 'utf8'),
) as Fixture;
const keyring = new Keyring(
  [{ id: fixture.key.id, key: Buffer.from(fixture.key.base64, 'base64') }],
  fixture.key.id,
);

describe('AES-256-GCM keyring', () => {
  it.each(fixture.cases.map((c) => [c.aad, c] as const))(
    'decrypts the shared fixture %s',
    (_aad, c) => {
      const pt = keyring.decrypt(
        {
          keyId: 'test',
          nonce: Buffer.from(c.nonce, 'hex'),
          ciphertext: Buffer.from(c.ciphertextBase64, 'base64'),
        },
        c.aad,
      );
      expect(pt.toString('utf8')).toBe(c.plaintextUtf8);
    },
  );

  it('binds ciphertext to its associated data (no cross-workspace substitution)', () => {
    const sealed = keyring.encrypt(
      '{"token":"x"}',
      credentialAad('ws-a', 'cred-1', 'http_bearer', 1),
    );
    expect(() =>
      keyring.decrypt(sealed, credentialAad('ws-b', 'cred-1', 'http_bearer', 1)),
    ).toThrow(DecryptionError);
    expect(() =>
      keyring.decrypt(sealed, credentialAad('ws-a', 'cred-1', 'http_bearer', 2)),
    ).toThrow(DecryptionError);
    expect(
      keyring.decrypt(sealed, credentialAad('ws-a', 'cred-1', 'http_bearer', 1)).toString(),
    ).toBe('{"token":"x"}');
  });

  it('uses a fresh nonce per encryption and detects tampering', () => {
    const a = keyring.encrypt('same', 'aad');
    const b = keyring.encrypt('same', 'aad');
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    const tampered = Buffer.from(a.ciphertext);
    tampered[0]! ^= 1;
    expect(() => keyring.decrypt({ ...a, ciphertext: tampered }, 'aad')).toThrow(DecryptionError);
    expect(() => keyring.decrypt({ ...a, keyId: 'other' }, 'aad')).toThrow(/unknown key id/);
    expect(() => keyring.decrypt({ ...a, nonce: Buffer.alloc(4) }, 'aad')).toThrow(/malformed/);
  });

  it('decrypts old ciphertexts after rotating the active key', () => {
    const oldKey = { id: 'old', key: Buffer.alloc(32, 3) };
    const sealed = new Keyring([oldKey], 'old').encrypt('secret', 'aad');
    const rotated = new Keyring([{ id: 'new', key: Buffer.alloc(32, 4) }, oldKey], 'new');
    expect(rotated.decrypt(sealed, 'aad').toString()).toBe('secret');
    expect(rotated.encrypt('x', 'aad').keyId).toBe('new');
    expect(() => new Keyring([oldKey], 'missing')).toThrow();
  });

  it('formats associated data exactly as the spec requires', () => {
    expect(webhookSecretAad('w', 'e', 3)).toBe('flowforge.webhook-secret.v1|w|e|3');
    expect(credentialAad('w', 'c', 'api_key', 2)).toBe('flowforge.credential.v1|w|c|api_key|2');
  });
});

describe('webhook signatures', () => {
  it.each(fixture.webhookSignatures.map((s) => [s.body || '(empty)', s] as const))(
    'matches the fixture for %s',
    (_b, s) => {
      expect(webhookSignature(s.secret, s.timestamp, s.body)).toBe(s.signature);
      // The documented Node example produces the same header.
      expect(signWebhook(s.secret, s.body, s.timestamp)).toBe(`t=${s.timestamp},v1=${s.signature}`);
    },
  );

  it('parses well-formed headers and rejects everything else', () => {
    const sig = 'a'.repeat(64);
    expect(parseSignatureHeader(`t=123,v1=${sig}`)).toEqual({ timestamp: 123, signatures: [sig] });
    expect(parseSignatureHeader(`t=123, v1=${sig}, v1=${'b'.repeat(64)}`)?.signatures).toHaveLength(
      2,
    );
    for (const bad of [
      undefined,
      '',
      't=123',
      `v1=${sig}`,
      `t=abc,v1=${sig}`,
      `t=1,v1=${sig.slice(1)}`,
      `t=1,v1=${'A'.repeat(64)}`,
      'x'.repeat(2000),
    ]) {
      expect(parseSignatureHeader(bad)).toBeNull();
    }
  });
});

describe('tokens', () => {
  it('derives a stable per-session CSRF token that differs across sessions and secrets', () => {
    const a = csrfTokenFor('secret-1', 'session-1');
    expect(a).toBe(csrfTokenFor('secret-1', 'session-1'));
    expect(a).not.toBe(csrfTokenFor('secret-1', 'session-2'));
    expect(a).not.toBe(csrfTokenFor('secret-2', 'session-1'));
  });

  it('compares in constant time and handles different lengths', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
  });

  it('hashes deterministically', () => {
    expect(sha256Hex('x')).toMatch(/^[0-9a-f]{64}$/);
  });
});
