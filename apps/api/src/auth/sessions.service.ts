import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { randomToken, sha256 } from '../common/crypto.js';
import { clientIp, userAgent, type AuthContext } from '../common/request-context.js';
import { DatabaseService, type Executor } from '../db/database.service.js';
import { sessions, users } from '../db/schema.js';

/** last_seen_at/idle expiry are only written when older than this, to avoid a write per request. */
const TOUCH_INTERVAL_MS = 60_000;

@Injectable()
export class SessionsService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Creates a session and sets the cookie. The token never touches the database in clear. */
  async create(
    userId: string,
    req: FastifyRequest,
    reply: FastifyReply,
    executor: Executor = this.database.db,
  ) {
    const token = randomToken(32);
    const now = Date.now();
    const absolute = new Date(now + this.config.SESSION_ABSOLUTE_TIMEOUT_SECONDS * 1000);
    const idle = new Date(
      Math.min(now + this.config.SESSION_IDLE_TIMEOUT_SECONDS * 1000, absolute.getTime()),
    );
    const [row] = await executor
      .insert(sessions)
      .values({
        tokenHash: sha256(token),
        userId,
        idleExpiresAt: idle,
        absoluteExpiresAt: absolute,
        ipAddress: clientIp(req),
        userAgent: userAgent(req),
      })
      .returning({ id: sessions.id, absoluteExpiresAt: sessions.absoluteExpiresAt });
    void reply.setCookie(this.config.cookieName, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.secureCookies,
      path: '/',
      expires: absolute,
    });
    return row!;
  }

  clearCookie(reply: FastifyReply): void {
    void reply.clearCookie(this.config.cookieName, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.secureCookies,
    });
  }

  tokenFrom(req: FastifyRequest): string | null {
    const token = req.cookies?.[this.config.cookieName];
    return token && token.length <= 128 ? token : null;
  }

  /** Resolves a cookie token into an authenticated context, sliding the idle expiry. */
  async resolve(token: string): Promise<AuthContext | null> {
    const [row] = await this.database.db
      .select({
        sessionId: sessions.id,
        lastSeenAt: sessions.lastSeenAt,
        idleExpiresAt: sessions.idleExpiresAt,
        absoluteExpiresAt: sessions.absoluteExpiresAt,
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        userCreatedAt: users.createdAt,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(
        and(
          eq(sessions.tokenHash, sha256(token)),
          isNull(sessions.revokedAt),
          gt(sessions.idleExpiresAt, sql`now()`),
          gt(sessions.absoluteExpiresAt, sql`now()`),
        ),
      )
      .limit(1);
    if (!row) return null;
    let idleExpiresAt = row.idleExpiresAt;
    if (Date.now() - row.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      const [touched] = await this.database.db
        .update(sessions)
        .set({
          lastSeenAt: sql`now()`,
          idleExpiresAt: sql`least(now() + make_interval(secs => ${this.config.SESSION_IDLE_TIMEOUT_SECONDS}), ${sessions.absoluteExpiresAt})`,
        })
        .where(and(eq(sessions.id, row.sessionId), isNull(sessions.revokedAt)))
        .returning({ idleExpiresAt: sessions.idleExpiresAt });
      if (touched) idleExpiresAt = touched.idleExpiresAt;
    }
    return {
      userId: row.userId,
      email: row.email,
      displayName: row.displayName,
      userCreatedAt: row.userCreatedAt,
      sessionId: row.sessionId,
      sessionExpiresAt: idleExpiresAt,
    };
  }

  /** Cheap validity check used by long-lived SSE connections. */
  async isActive(sessionId: string): Promise<boolean> {
    const [row] = await this.database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, sessionId),
          isNull(sessions.revokedAt),
          gt(sessions.idleExpiresAt, sql`now()`),
          gt(sessions.absoluteExpiresAt, sql`now()`),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  async revoke(
    sessionId: string,
    reason: string,
    userId?: string,
    executor: Executor = this.database.db,
  ): Promise<boolean> {
    const rows = await executor
      .update(sessions)
      .set({ revokedAt: sql`now()`, revokedReason: reason })
      .where(
        and(
          eq(sessions.id, sessionId),
          isNull(sessions.revokedAt),
          userId ? eq(sessions.userId, userId) : undefined,
        ),
      )
      .returning({ id: sessions.id });
    return rows.length > 0;
  }

  async revokeAllForUser(
    userId: string,
    reason: string,
    exceptSessionId?: string,
    executor: Executor = this.database.db,
  ) {
    await executor
      .update(sessions)
      .set({ revokedAt: sql`now()`, revokedReason: reason })
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          exceptSessionId ? ne(sessions.id, exceptSessionId) : undefined,
        ),
      );
  }

  listActive(userId: string) {
    return this.database.db
      .select({
        id: sessions.id,
        createdAt: sessions.createdAt,
        lastSeenAt: sessions.lastSeenAt,
        idleExpiresAt: sessions.idleExpiresAt,
        ipAddress: sessions.ipAddress,
        userAgent: sessions.userAgent,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          gt(sessions.idleExpiresAt, sql`now()`),
          gt(sessions.absoluteExpiresAt, sql`now()`),
        ),
      )
      .orderBy(desc(sessions.lastSeenAt))
      .limit(100);
  }
}
