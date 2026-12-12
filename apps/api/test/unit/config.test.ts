import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseKeyring } from '../../src/config/config.js';

const randomKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 251)).toString(
  'base64',
);
const base = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
  SESSION_SECRET: 'a-sufficiently-long-and-random-secret-QW9vX2ZsbXF0',
  FLOWFORGE_ENCRYPTION_KEYS: `k1:${randomKey}`,
  FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID: 'k1',
};
const prod = {
  ...base,
  FLOWFORGE_ENV: 'production',
  PUBLIC_BASE_URL: 'https://flowforge.example.com',
  SMTP_URL: 'smtp://mail:587',
};

describe('loadConfig', () => {
  it('applies development defaults', () => {
    const c = loadConfig(base);
    expect(c.production).toBe(false);
    expect(c.cookieName).toBe('ff_session');
    expect(c.secureCookies).toBe(false);
    expect(c.EXECUTION_MAX_INPUT_BYTES).toBe(262144);
    expect(c.allowedOrigins).toEqual(['http://localhost:8080']);
  });

  it('treats empty strings as unset (compose passes empty optional variables)', () => {
    expect(
      loadConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: '', SMTP_URL: '' })
        .OTEL_EXPORTER_OTLP_ENDPOINT,
    ).toBeUndefined();
  });

  it('accepts a hardened production configuration with __Host- cookies', () => {
    const c = loadConfig(prod);
    expect(c.production).toBe(true);
    expect(c.cookieName).toBe('__Host-ff_session');
    expect(c.secureCookies).toBe(true);
  });

  it.each([
    [
      'published dev session secret',
      { SESSION_SECRET: 'flowforge-development-session-secret-not-for-production' },
      /SESSION_SECRET is a published/,
    ],
    [
      'published dev encryption key',
      {
        FLOWFORGE_ENCRYPTION_KEYS: 'dev1:Zmxvd2ZvcmdlLWRldi1rZXktZG8tbm90LXVzZSEhISE=',
        FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID: 'dev1',
      },
      /published development key/,
    ],
    [
      'non-random key',
      { FLOWFORGE_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}` },
      /not random/,
    ],
    ['http public URL', { PUBLIC_BASE_URL: 'http://flowforge.example.com' }, /must use https/],
    ['missing SMTP', { SMTP_URL: undefined }, /SMTP_URL is required/],
    ['demo seeding in production', { FLOWFORGE_SEED_DEMO: 'true' }, /FLOWFORGE_SEED_DEMO/],
    [
      'low entropy session secret',
      { SESSION_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      /entropy/,
    ],
  ])('rejects production config with %s', (_name, patch, message) => {
    expect(() => loadConfig({ ...prod, ...patch } as NodeJS.ProcessEnv)).toThrow(message);
  });

  it('rejects wildcard CORS in any environment', () => {
    expect(() => loadConfig({ ...base, CORS_ALLOWED_ORIGINS: '*' })).toThrow(/must not contain/);
  });

  it('requires secrets and a consistent keyring', () => {
    expect(() => loadConfig({ ...base, SESSION_SECRET: 'short' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID: 'nope' })).toThrow(
      /not present/,
    );
    expect(() => loadConfig({ ...base, DATABASE_URL: undefined } as NodeJS.ProcessEnv)).toThrow(
      /DATABASE_URL/,
    );
    expect(() => loadConfig({ ...base, ARGON2_MEMORY_KIB: '1024' })).toThrow(ConfigError);
  });

  it('parses multi-key keyrings and rejects malformed entries', () => {
    expect(parseKeyring(`a:${randomKey}, b:${randomKey}`).map((k) => k.id)).toEqual(['a', 'b']);
    expect(() => parseKeyring('nocolon')).toThrow(/keyId:base64key/);
    expect(() => parseKeyring(`bad id:${randomKey}`)).toThrow(/invalid encryption key id/);
    expect(() => parseKeyring('a:c2hvcnQ=')).toThrow(/32 bytes/);
    expect(() => parseKeyring(`a:${randomKey},a:${randomKey}`)).toThrow(/duplicate/);
    expect(() => parseKeyring(' , ')).toThrow(/empty/);
  });
});
