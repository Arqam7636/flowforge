import { describe, expect, it } from 'vitest';
import { describeUserAgent } from './account/user-agent';
import { safeNext } from './auth/require-auth';
import { credentialFormSchema, toCredentialData } from './credentials/credential-form';
import { dayBound } from './executions/filters';
import { parseImport } from './workflows/import-dialog';
import { formatDuration, formatPercent } from '@/lib/format';

const blank = {
  name: 'n',
  type: 'http_bearer' as const,
  replaceSecret: true,
  token: '',
  key: '',
  username: '',
  password: '',
  host: '',
  port: '587',
  secure: false,
  from: '',
};

describe('credential form', () => {
  it('requires the secret when creating', () => {
    const r = credentialFormSchema('create').safeParse(blank);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['token']);
  });
  it('keeps the stored secret when editing without replacing it', () => {
    expect(credentialFormSchema('edit').safeParse({ ...blank, replaceSecret: false }).success).toBe(
      true,
    );
  });
  it('validates SMTP port and sender', () => {
    const r = credentialFormSchema('create').safeParse({
      ...blank,
      type: 'smtp',
      host: 'smtp.x',
      username: 'u',
      password: 'p',
      port: '99999',
      from: 'nope',
    });
    expect(r.error?.issues.map((i) => i.path[0]).sort()).toEqual(['from', 'port']);
  });
  it('maps form values to the write-only payload for the type only', () => {
    expect(
      toCredentialData({
        ...blank,
        type: 'http_basic',
        username: 'a',
        password: 'b',
        token: 'leftover',
      }),
    ).toEqual({ type: 'http_basic', username: 'a', password: 'b' });
    expect(
      toCredentialData({
        ...blank,
        type: 'smtp',
        host: 'h',
        port: '465',
        secure: true,
        username: 'u',
        password: 'p',
        from: 'a@b.co',
      }),
    ).toMatchObject({ port: 465, secure: true });
  });
});

describe('safeNext (open-redirect protection)', () => {
  it.each([
    ['/w/1/executions', '/w/1/executions'],
    ['https://evil.example', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    [null, '/'],
  ])('%s → %s', (input, out) => expect(safeNext(input)).toBe(out));
});

describe('parseImport', () => {
  const doc = {
    format: 'flowforge.workflow',
    exportVersion: 1,
    name: 'X',
    definition: {
      schemaVersion: 1,
      nodes: [{ id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} }],
      edges: [],
    },
  };
  it('accepts a valid export', () => {
    const r = parseImport(JSON.stringify(doc));
    expect(r.ok && r.issues).toEqual([]);
  });
  it('reports validation issues without rejecting the import', () => {
    const r = parseImport(
      JSON.stringify({ ...doc, definition: { schemaVersion: 1, nodes: [], edges: [] } }),
    );
    expect(r.ok && r.issues.map((i) => i.code)).toEqual(['MISSING_TRIGGER']);
  });
  it.each([
    'not json',
    '[]',
    JSON.stringify({ ...doc, format: 'n8n' }),
    JSON.stringify({ ...doc, name: '' }),
  ])('rejects %s', (text) => {
    expect(parseImport(text).ok).toBe(false);
  });
});

describe('formatting helpers', () => {
  it('formats durations and percentages', () => {
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(12_400)).toBe('12.4 s');
    expect(formatDuration(185_000)).toBe('3 m 05 s');
    expect(formatDuration(null)).toBe('—');
    expect(formatPercent(0.9512)).toBe('95.1%');
    expect(formatPercent(1)).toBe('100%');
  });
  it('turns date inputs into local day bounds', () => {
    const start = new Date(dayBound('2026-03-01', false)!);
    const end = new Date(dayBound('2026-03-01', true)!);
    expect(end.getTime() - start.getTime()).toBeGreaterThanOrEqual(23 * 3600_000);
    expect(dayBound('', false)).toBeUndefined();
  });
  it('describes user agents', () => {
    expect(
      describeUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Gecko/20100101 Firefox/130.0',
      ),
    ).toBe('Firefox on macOS');
    expect(describeUserAgent(null)).toBe('Unknown device');
  });
});
