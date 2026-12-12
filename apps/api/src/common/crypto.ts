import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { KeyringEntry } from '../config/config.js';

/** SHA-256 digest, used for storing bearer tokens (sessions, reset and invitation tokens). */
export const sha256 = (data: string | Buffer): Buffer => createHash('sha256').update(data).digest();
export const sha256Hex = (data: string | Buffer): string =>
  createHash('sha256').update(data).digest('hex');

/** 256-bit random token, base64url encoded. */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  // Compare digests so length differences do not leak through an early return.
  return timingSafeEqual(sha256(ab), sha256(bb)) && ab.length === bb.length;
}

export interface Sealed {
  keyId: string;
  nonce: Buffer;
  ciphertext: Buffer;
}

export class DecryptionError extends Error {}

/**
 * AES-256-GCM with associated data, per docs/security/credential-encryption.md. A fresh 96-bit
 * random nonce is generated for every encryption; the ciphertext column holds ciphertext ‖ tag.
 */
export class Keyring {
  private readonly keys: Map<string, Buffer>;

  constructor(
    entries: KeyringEntry[],
    private readonly activeKeyId: string,
  ) {
    this.keys = new Map(entries.map((e) => [e.id, e.key]));
    if (!this.keys.has(activeKeyId)) throw new Error('active key not in keyring');
  }

  get activeId(): string {
    return this.activeKeyId;
  }

  encrypt(plaintext: Buffer | string, aad: string): Sealed {
    const key = this.keys.get(this.activeKeyId)!;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { keyId: this.activeKeyId, nonce, ciphertext: ct };
  }

  decrypt(sealed: Sealed, aad: string): Buffer {
    const key = this.keys.get(sealed.keyId);
    if (!key) throw new DecryptionError(`unknown key id ${sealed.keyId}`);
    if (sealed.nonce.length !== 12 || sealed.ciphertext.length < 17)
      throw new DecryptionError('malformed ciphertext');
    const tag = sealed.ciphertext.subarray(sealed.ciphertext.length - 16);
    const body = sealed.ciphertext.subarray(0, sealed.ciphertext.length - 16);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.nonce);
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      throw new DecryptionError('authentication failed');
    }
  }
}

export const credentialAad = (
  workspaceId: string,
  credentialId: string,
  type: string,
  version: number,
) => `flowforge.credential.v1|${workspaceId}|${credentialId}|${type}|${version}`;

export const webhookSecretAad = (workspaceId: string, endpointId: string, secretVersion: number) =>
  `flowforge.webhook-secret.v1|${workspaceId}|${endpointId}|${secretVersion}`;

/** CSRF token bound to a session: HMAC(SESSION_SECRET, "csrf|" + sessionId). */
export function csrfTokenFor(sessionSecret: string, sessionId: string): string {
  return createHmac('sha256', sessionSecret).update(`csrf|${sessionId}`).digest('base64url');
}

export function webhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer | string,
): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

export interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

/** Parses `t=<unix>,v1=<hex>[,v1=<hex>]`. Returns null for anything malformed. */
export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || header.length > 1024) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v && /^\d{1,12}$/.test(v)) timestamp = Number(v);
    else if (k === 'v1' && v && /^[0-9a-f]{64}$/.test(v)) signatures.push(v);
  }
  if (timestamp === null || signatures.length === 0 || signatures.length > 5) return null;
  return { timestamp, signatures };
}
