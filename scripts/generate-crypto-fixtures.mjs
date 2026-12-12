// Generates tests/fixtures/crypto/aes-gcm.json: ciphertexts produced by Node's crypto with the
// exact format of docs/security/credential-encryption.md. The Go worker test decrypts them, which
// proves the two implementations agree. The keys below are test-only and never used elsewhere.
import { createCipheriv, createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const key = Buffer.alloc(32, 7);
const cases = [
  {
    kind: 'credential',
    aad: 'flowforge.credential.v1|0193e5d4-0000-7000-8000-000000000001|0193e5d4-0000-7000-8000-0000000000c1|http_bearer|1',
    plaintext: { token: 'test-token-123' },
    nonce: '000102030405060708090a0b',
  },
  {
    kind: 'credential',
    aad: 'flowforge.credential.v1|0193e5d4-0000-7000-8000-000000000001|0193e5d4-0000-7000-8000-0000000000c2|http_basic|3',
    plaintext: { username: 'ada', password: 'p@ss wörd' },
    nonce: '0f0e0d0c0b0a090807060504',
  },
  {
    kind: 'webhook-secret',
    aad: 'flowforge.webhook-secret.v1|0193e5d4-0000-7000-8000-000000000001|0193e5d4-0000-7000-8000-0000000000e1|1',
    plaintext: 'whsec_dGVzdC1vbmx5LXdlYmhvb2stc2VjcmV0LTMyYnl0ZXM',
    nonce: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  },
];
const out = {
  key: { id: 'test', base64: key.toString('base64') },
  cases: cases.map((c) => {
    const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(c.nonce, 'hex'));
    cipher.setAAD(Buffer.from(c.aad, 'utf8'));
    const pt = Buffer.from(
      typeof c.plaintext === 'string' ? c.plaintext : JSON.stringify(c.plaintext),
      'utf8',
    );
    const ct = Buffer.concat([cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
    return { ...c, plaintextUtf8: pt.toString('utf8'), ciphertextBase64: ct.toString('base64') };
  }),
  webhookSignatures: [
    { secret: 'whsec_test', timestamp: 1765500000, body: '{"type":"order","id":7}' },
    { secret: 'whsec_test', timestamp: 1765500000, body: '' },
  ].map((s) => ({
    ...s,
    signature: createHmac('sha256', s.secret).update(`${s.timestamp}.${s.body}`).digest('hex'),
  })),
};
writeFileSync(
  new URL('../tests/fixtures/crypto/aes-gcm.json', import.meta.url),
  JSON.stringify(out, null, 2) + '\n',
);
console.log(`wrote ${out.cases.length} crypto cases`);
