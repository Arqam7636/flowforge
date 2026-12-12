import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  ORIGIN,
  PASSWORD,
  startApp,
  uniqueEmail,
  type TestApp,
} from '../support/harness.js';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
});
afterAll(() => t.close());

describe('registration and login', () => {
  it('registers, creates a personal owner workspace and a hardened session cookie', async () => {
    const c = new Client(t);
    const email = uniqueEmail();
    const res = await c.post('/api/v1/auth/register', {
      email: email.toUpperCase(),
      password: PASSWORD,
      displayName: 'Ada',
    });
    expect(res.statusCode).toBe(201);
    const me = res.json();
    expect(me.user.email).toBe(email);
    expect(me.workspaces).toHaveLength(1);
    expect(me.workspaces[0].role).toBe('owner');
    const cookie = res.cookies.find((k) => k.name === 'ff_session')!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe('Lax');
    expect(cookie.path).toBe('/');
    expect(cookie.value.length).toBeGreaterThanOrEqual(43);
    // Only the SHA-256 of the token is stored.
    const stored = await t.db.query('SELECT token_hash FROM sessions WHERE user_id = $1', [
      me.user.id,
    ]);
    expect(stored.rows[0].token_hash.toString('base64url')).not.toBe(cookie.value);
    // Password hashes are Argon2id.
    const user = await t.db.query('SELECT password_hash FROM users WHERE id = $1', [me.user.id]);
    expect(user.rows[0].password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('rejects duplicate registration, weak passwords and malformed input', async () => {
    const c = new Client(t);
    const email = uniqueEmail();
    await c.register(email);
    const dup = await new Client(t).post('/api/v1/auth/register', {
      email,
      password: PASSWORD,
      displayName: 'X',
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().code).toBe('email-unavailable');
    const weak = await new Client(t).post('/api/v1/auth/register', {
      email: uniqueEmail(),
      password: 'short',
      displayName: 'X',
    });
    expect(weak.statusCode).toBe(400);
    expect(weak.headers['content-type']).toContain('application/problem+json');
    expect(weak.json().errors[0].path).toBe('body.password');
  });

  it('gives identical answers for unknown accounts and wrong passwords', async () => {
    const email = uniqueEmail();
    await new Client(t).register(email);
    const wrong = await new Client(t).post('/api/v1/auth/login', {
      email,
      password: 'wrong password!!',
    });
    const unknown = await new Client(t).post('/api/v1/auth/login', {
      email: uniqueEmail(),
      password: 'wrong password!!',
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    const strip = (b: Record<string, unknown>) => ({ ...b, requestId: undefined });
    expect(strip(wrong.json())).toEqual(strip(unknown.json()));
    const r1 = await new Client(t).post('/api/v1/auth/password/reset-request', { email });
    const r2 = await new Client(t).post('/api/v1/auth/password/reset-request', {
      email: uniqueEmail(),
    });
    expect([r1.statusCode, r2.statusCode]).toEqual([202, 202]);
    expect(r1.body).toBe(r2.body);
  });

  it('logs in, rotates away a presented session, and logs out', async () => {
    const email = uniqueEmail();
    const c = new Client(t);
    const first = await c.register(email);
    const second = await c.login(email);
    expect(second.session.id).not.toBe(first.session.id);
    const old = await t.db.query('SELECT revoked_at, revoked_reason FROM sessions WHERE id = $1', [
      first.session.id,
    ]);
    expect(old.rows[0].revoked_reason).toBe('replaced');
    expect((await c.get('/api/v1/auth/me')).statusCode).toBe(200);
    const cookieBefore = c.cookie;
    expect((await c.post('/api/v1/auth/logout')).statusCode).toBe(204);
    c.cookie = cookieBefore;
    expect((await c.get('/api/v1/auth/me')).statusCode).toBe(401);
  });
});

describe('sessions', () => {
  it('lists and revokes sessions; a revoked session stops working immediately', async () => {
    const email = uniqueEmail();
    const laptop = new Client(t);
    await laptop.register(email);
    const phone = new Client(t);
    const phoneMe = await phone.login(email);
    const list = await laptop.get('/api/v1/auth/sessions');
    expect(list.json().items.map((s: { id: string }) => s.id)).toContain(phoneMe.session.id);
    expect((await laptop.delete(`/api/v1/auth/sessions/${phoneMe.session.id}`)).statusCode).toBe(
      204,
    );
    expect((await phone.get('/api/v1/auth/me')).statusCode).toBe(401);
    expect((await laptop.delete(`/api/v1/auth/sessions/${phoneMe.session.id}`)).statusCode).toBe(
      404,
    );
  });

  it('rejects expired and forged cookies', async () => {
    const c = new Client(t);
    const me = await c.register();
    await t.db.query(
      `UPDATE sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1`,
      [me.session.id],
    );
    expect((await c.get('/api/v1/auth/me')).statusCode).toBe(401);
    c.cookie = 'ff_session=forged-token-value';
    expect((await c.get('/api/v1/auth/me')).statusCode).toBe(401);
  });

  it('changing the password revokes every other session and rotates the current one', async () => {
    const email = uniqueEmail();
    const a = new Client(t);
    const before = await a.register(email);
    const b = new Client(t);
    await b.login(email);
    const bad = await a.post('/api/v1/auth/password/change', {
      currentPassword: 'nope nope nope',
      newPassword: 'another long password',
    });
    expect(bad.statusCode).toBe(401);
    const res = await a.post('/api/v1/auth/password/change', {
      currentPassword: PASSWORD,
      newPassword: 'another long password',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().session.id).not.toBe(before.session.id);
    a.csrf = res.json().csrfToken;
    expect((await a.get('/api/v1/auth/me')).statusCode).toBe(200);
    expect((await b.get('/api/v1/auth/me')).statusCode).toBe(401);
    await new Client(t).login(email, 'another long password');
  });
});

describe('password reset', () => {
  it('emails a single-use, expiring token and revokes all sessions', async () => {
    const email = uniqueEmail();
    const c = new Client(t);
    await c.register(email);
    await new Client(t).post('/api/v1/auth/password/reset-request', { email });
    await new Promise((r) => setTimeout(r, 50));
    const mail = t.mail.captured.filter((m) => m.to === email).at(-1)!;
    const token = decodeURIComponent(/token=([^\s]+)/.exec(mail.text)![1]!);
    const ok = await new Client(t).post('/api/v1/auth/password/reset', {
      token,
      newPassword: 'brand new password 1',
    });
    expect(ok.statusCode).toBe(204);
    expect((await c.get('/api/v1/auth/me')).statusCode).toBe(401);
    const reuse = await new Client(t).post('/api/v1/auth/password/reset', {
      token,
      newPassword: 'brand new password 2',
    });
    expect(reuse.statusCode).toBe(400);
    await new Client(t).login(email, 'brand new password 1');

    await new Client(t).post('/api/v1/auth/password/reset-request', { email });
    await new Promise((r) => setTimeout(r, 50));
    const second = decodeURIComponent(
      /token=([^\s]+)/.exec(t.mail.captured.filter((m) => m.to === email).at(-1)!.text)![1]!,
    );
    await t.db.query(
      `UPDATE password_reset_tokens SET expires_at = created_at + interval '1 millisecond' WHERE used_at IS NULL`,
    );
    expect(
      (
        await new Client(t).post('/api/v1/auth/password/reset', {
          token: second,
          newPassword: 'brand new password 3',
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe('CSRF and origin checks', () => {
  it('requires the session-bound CSRF token on unsafe requests', async () => {
    const c = new Client(t);
    await c.register();
    const token = c.csrf;
    c.csrf = null;
    const missing = await c.post('/api/v1/workspaces', { name: 'x' });
    expect(missing.statusCode).toBe(403);
    expect(missing.json().code).toBe('csrf-token-invalid');
    c.csrf = 'A'.repeat(43);
    expect((await c.post('/api/v1/workspaces', { name: 'x' })).statusCode).toBe(403);
    // Another user's token does not work for this session.
    const other = new Client(t);
    await other.register();
    c.csrf = other.csrf;
    expect((await c.post('/api/v1/workspaces', { name: 'x' })).statusCode).toBe(403);
    c.csrf = token;
    expect((await c.post('/api/v1/workspaces', { name: 'x' })).statusCode).toBe(201);
  });

  it('rejects unsafe requests from foreign origins, including login CSRF', async () => {
    const c = new Client(t);
    await c.register();
    expect(
      (await c.post('/api/v1/workspaces', { name: 'x' }, { origin: 'https://evil.example' }))
        .statusCode,
    ).toBe(403);
    expect((await c.post('/api/v1/workspaces', { name: 'x' }, { origin: 'null' })).statusCode).toBe(
      403,
    );
    expect(
      (await c.post('/api/v1/workspaces', { name: 'x' }, { referer: 'https://evil.example/page' }))
        .statusCode,
    ).toBe(403);
    expect((await c.post('/api/v1/workspaces', { name: 'x' }, { origin: ORIGIN })).statusCode).toBe(
      201,
    );
    const login = await new Client(t).post(
      '/api/v1/auth/login',
      { email: 'a@b.co', password: 'x' },
      { origin: 'https://evil.example' },
    );
    expect(login.json().code).toBe('origin-not-allowed');
  });
});

describe('rate limiting', () => {
  it('limits authentication attempts per IP with problem details and Retry-After', async () => {
    const limited = await startApp({ RATE_LIMIT_AUTH_PER_15_MIN: '3' });
    try {
      const c = new Client(limited);
      c.ip = `10.${Math.floor(Math.random() * 200)}.0.${Math.floor(Math.random() * 200)}`;
      const codes: number[] = [];
      for (let i = 0; i < 5; i++)
        codes.push(
          (await c.post('/api/v1/auth/login', { email: uniqueEmail(), password: 'x' })).statusCode,
        );
      expect(codes.slice(0, 3)).toEqual([401, 401, 401]);
      const last = await c.post('/api/v1/auth/login', { email: uniqueEmail(), password: 'x' });
      expect(last.statusCode).toBe(429);
      expect(last.json().code).toBe('rate-limited');
      expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });

  it('applies the global per-IP limit', async () => {
    const limited = await startApp({ RATE_LIMIT_GLOBAL_PER_MINUTE: '5' });
    try {
      const c = new Client(limited);
      c.ip = `10.250.${Math.floor(Math.random() * 200)}.1`;
      const codes: number[] = [];
      for (let i = 0; i < 7; i++) codes.push((await c.get('/api/v1/auth/me')).statusCode);
      expect(codes.slice(0, 5).every((s) => s === 401)).toBe(true);
      expect(codes[6]).toBe(429);
      expect((await c.get('/healthz')).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });
});

describe('health and transport', () => {
  it('exposes liveness, readiness, request ids and the OpenAPI document', async () => {
    const live = await t.fastify.inject({ method: 'GET', url: '/healthz' });
    expect(live.json()).toEqual({ status: 'ok' });
    const ready = await t.fastify.inject({ method: 'GET', url: '/readyz' });
    expect(ready.json().checks).toEqual({ database: 'ok', redis: 'ok' });
    const withId = await t.fastify.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { 'x-request-id': 'client-request-0001' },
    });
    expect(withId.headers['x-request-id']).toBe('client-request-0001');
    expect(withId.json().requestId).toBe('client-request-0001');
    const bogus = await t.fastify.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { 'x-request-id': 'bad id\nwith newline' },
    });
    expect(bogus.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const doc = await t.fastify.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(doc.json().openapi).toBe('3.1.0');
    expect(live.headers['x-content-type-options']).toBe('nosniff');
  });

  it('rejects malformed JSON, prototype pollution and unsupported media types', async () => {
    const send = (payload: string, type = 'application/json') =>
      t.fastify.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { 'content-type': type },
        payload,
      });
    expect((await send('{bad')).statusCode).toBe(400);
    expect(
      (await send('{"__proto__":{"admin":true},"email":"a@b.co","password":"x"}')).statusCode,
    ).toBe(400);
    expect((await send('<x/>', 'application/xml')).statusCode).toBe(415);
    const big = await send(JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(1_100_000) }));
    expect(big.statusCode).toBe(413);
    expect(big.json().code).toBe('payload-too-large');
  });
});
