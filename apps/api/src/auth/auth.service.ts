import type { CurrentUser } from '@flowforge/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService } from '../common/audit.service.js';
import { csrfTokenFor, randomToken, sha256 } from '../common/crypto.js';
import { iso } from '../common/format.js';
import { ProblemError, problems } from '../common/problem.js';
import { clientIp, type AuthContext } from '../common/request-context.js';
import { DatabaseService } from '../db/database.service.js';
import { passwordResetTokens, users, workspaceMembers, workspaces } from '../db/schema.js';
import { MailService } from '../mail/mail.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { PasswordsService } from './passwords.service.js';
import { RateLimiterService } from './rate-limiter.service.js';
import { SessionsService } from './sessions.service.js';

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
const isUniqueViolation = (err: unknown) =>
  (err as { code?: string; cause?: { code?: string } })?.code === '23505' ||
  (err as { cause?: { code?: string } })?.cause?.code === '23505';

@Injectable()
export class AuthService {
  constructor(
    private readonly database: DatabaseService,
    private readonly passwords: PasswordsService,
    private readonly sessions: SessionsService,
    private readonly limiter: RateLimiterService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly workspaces: WorkspacesService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private async limitAuth(req: FastifyRequest, email?: string): Promise<void> {
    const window = 15 * 60;
    await this.limiter.consume(
      'auth-ip',
      clientIp(req) ?? 'unknown',
      this.config.RATE_LIMIT_AUTH_PER_15_MIN,
      window,
    );
    if (email)
      await this.limiter.consume(
        'auth-email',
        sha256(email).toString('hex'),
        Math.max(5, Math.floor(this.config.RATE_LIMIT_AUTH_PER_15_MIN / 2)),
        window,
      );
  }

  async currentUser(
    userId: string,
    sessionId: string,
    sessionExpiresAt: Date,
  ): Promise<CurrentUser> {
    const [user] = await this.database.db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) throw problems.unauthorized();
    const memberships = await this.database.db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        slug: workspaces.slug,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, userId))
      .orderBy(asc(workspaces.name), asc(workspaces.id));
    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        createdAt: iso(user.createdAt),
      },
      workspaces: memberships,
      session: { id: sessionId, expiresAt: iso(sessionExpiresAt) },
      csrfToken: csrfTokenFor(this.config.SESSION_SECRET, sessionId),
    };
  }

  /** Revokes the session presented by the request (if any) so a login never reuses it. */
  private async revokePresented(req: FastifyRequest): Promise<void> {
    const token = this.sessions.tokenFrom(req);
    if (!token) return;
    const auth = await this.sessions.resolve(token);
    if (auth) await this.sessions.revoke(auth.sessionId, 'replaced');
  }

  /**
   * Registration necessarily tells the caller whether an email is free (409 email-unavailable);
   * see docs/security/authentication.md for why we accept this and how it is rate limited.
   */
  async register(
    body: { email: string; password: string; displayName: string; workspaceName?: string },
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<CurrentUser> {
    await this.limitAuth(req);
    const passwordHash = await this.passwords.hash(body.password);
    await this.revokePresented(req);
    try {
      const result = await this.database.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({ email: body.email, displayName: body.displayName, passwordHash })
          .returning({ id: users.id });
        const workspace = await this.workspaces.createWithOwner(
          tx,
          user!.id,
          body.workspaceName ?? `${body.displayName}'s workspace`,
          undefined,
          this.config.demo
            ? { isDemo: true, maxConcurrentExecutions: this.config.DEMO_MAX_CONCURRENT_EXECUTIONS }
            : {},
        );
        if (this.config.demo) await this.workspaces.joinShowcase(tx, user!.id);
        const session = await this.sessions.create(user!.id, req, reply, tx);
        await this.audit.record(
          {
            workspaceId: null,
            action: 'auth.registered',
            targetType: 'user',
            targetId: user!.id,
            actorUserId: user!.id,
          },
          req,
          tx,
        );
        await this.audit.record(
          {
            workspaceId: workspace.id,
            action: 'workspace.created',
            targetType: 'workspace',
            targetId: workspace.id,
            actorUserId: user!.id,
          },
          req,
          tx,
        );
        return { userId: user!.id, session };
      });
      return this.currentUser(
        result.userId,
        result.session.id,
        this.idleExpiry(result.session.absoluteExpiresAt),
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        this.sessions.clearCookie(reply);
        throw problems.conflict(
          'email-unavailable',
          'An account with this email cannot be created.',
        );
      }
      throw err;
    }
  }

  private idleExpiry(absolute: Date): Date {
    return new Date(
      Math.min(Date.now() + this.config.SESSION_IDLE_TIMEOUT_SECONDS * 1000, absolute.getTime()),
    );
  }

  async login(
    body: { email: string; password: string },
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<CurrentUser> {
    await this.limitAuth(req, body.email);
    const [user] = await this.database.db
      .select({ id: users.id, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.email, body.email))
      .limit(1);
    // Always run one Argon2 verification so response time does not reveal whether the account exists.
    const ok = await this.passwords.verify(user?.passwordHash ?? null, body.password);
    if (!user || !ok) {
      await this.audit.record(
        {
          workspaceId: null,
          action: 'auth.login_failed',
          actorType: 'system',
          actorUserId: null,
          metadata: {},
        },
        req,
      );
      throw new ProblemError(401, 'invalid-credentials', 'Email or password is incorrect.');
    }
    if (this.passwords.needsRehash(user.passwordHash)) {
      await this.database.db
        .update(users)
        .set({ passwordHash: await this.passwords.hash(body.password) })
        .where(eq(users.id, user.id));
    }
    await this.revokePresented(req);
    const session = await this.sessions.create(user.id, req, reply);
    await this.audit.record(
      {
        workspaceId: null,
        action: 'auth.login',
        targetType: 'session',
        targetId: session.id,
        actorUserId: user.id,
      },
      req,
    );
    return this.currentUser(user.id, session.id, this.idleExpiry(session.absoluteExpiresAt));
  }

  async logout(auth: AuthContext, req: FastifyRequest, reply: FastifyReply): Promise<void> {
    await this.sessions.revoke(auth.sessionId, 'logout');
    this.sessions.clearCookie(reply);
    await this.audit.record(
      { workspaceId: null, action: 'auth.logout', targetType: 'session', targetId: auth.sessionId },
      req,
    );
  }

  async changePassword(
    auth: AuthContext,
    body: { currentPassword: string; newPassword: string },
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<CurrentUser> {
    await this.limitAuth(req, auth.email);
    const [user] = await this.database.db
      .select({ hash: users.passwordHash })
      .from(users)
      .where(eq(users.id, auth.userId));
    if (!user || !(await this.passwords.verify(user.hash, body.currentPassword))) {
      throw new ProblemError(401, 'invalid-credentials', 'Current password is incorrect.');
    }
    const hash = await this.passwords.hash(body.newPassword);
    const session = await this.database.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ passwordHash: hash, passwordChangedAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(users.id, auth.userId));
      // Rotate: every existing session (including this one) is revoked and a fresh one issued.
      await this.sessions.revokeAllForUser(auth.userId, 'password_changed', undefined, tx);
      const created = await this.sessions.create(auth.userId, req, reply, tx);
      await this.audit.record(
        {
          workspaceId: null,
          action: 'auth.password_changed',
          targetType: 'user',
          targetId: auth.userId,
        },
        req,
        tx,
      );
      return created;
    });
    return this.currentUser(auth.userId, session.id, this.idleExpiry(session.absoluteExpiresAt));
  }

  /** Always resolves the same way whether or not the account exists. */
  async requestReset(email: string, req: FastifyRequest): Promise<void> {
    await this.limitAuth(req, email);
    const [user] = await this.database.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (!user) return;
    const token = randomToken(32);
    await this.database.transaction(async (tx) => {
      // Only the newest link is valid.
      await tx
        .update(passwordResetTokens)
        .set({ usedAt: sql`now()` })
        .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));
      await tx.insert(passwordResetTokens).values({
        userId: user.id,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      });
      await this.audit.record(
        {
          workspaceId: null,
          action: 'auth.password_reset_requested',
          targetType: 'user',
          targetId: user.id,
          actorType: 'system',
          actorUserId: null,
        },
        req,
        tx,
      );
    });
    const link = `${this.config.PUBLIC_BASE_URL.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
    // Not awaited: SMTP latency would otherwise distinguish existing from unknown accounts.
    void this.mail.send({
      to: email,
      subject: 'Reset your FlowForge password',
      text: `Someone requested a password reset for your FlowForge account.\n\nOpen this link within 30 minutes to choose a new password:\n${link}\n\nIf this was not you, ignore this email.`,
    });
  }

  async resetPassword(
    body: { token: string; newPassword: string },
    req: FastifyRequest,
  ): Promise<void> {
    await this.limitAuth(req);
    const hash = await this.passwords.hash(body.newPassword);
    const done = await this.database.transaction(async (tx) => {
      // Conditional update makes the token single-use even under concurrent submissions.
      const [token] = await tx
        .update(passwordResetTokens)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(passwordResetTokens.tokenHash, sha256(body.token)),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, sql`now()`),
          ),
        )
        .returning({ userId: passwordResetTokens.userId });
      if (!token) return false;
      await tx
        .update(users)
        .set({ passwordHash: hash, passwordChangedAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(users.id, token.userId));
      await this.sessions.revokeAllForUser(token.userId, 'password_reset', undefined, tx);
      await this.audit.record(
        {
          workspaceId: null,
          action: 'auth.password_reset',
          targetType: 'user',
          targetId: token.userId,
          actorType: 'system',
          actorUserId: token.userId,
        },
        req,
        tx,
      );
      return true;
    });
    if (!done) throw problems.badRequest('This reset link is invalid or has expired.');
  }
}
