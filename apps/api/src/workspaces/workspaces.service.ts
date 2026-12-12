import { assignableRoles, type Role } from '@flowforge/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, gt, isNull, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService } from '../common/audit.service.js';
import { randomToken, sha256 } from '../common/crypto.js';
import { iso, slugify } from '../common/format.js';
import { demoRestricted } from '../common/demo.js';
import { ProblemError, problems } from '../common/problem.js';
import type { AuthContext, MembershipContext } from '../common/request-context.js';
import { DatabaseService, type Executor, type Tx } from '../db/database.service.js';
import { users, workspaceInvitations, workspaceMembers, workspaces } from '../db/schema.js';
import { MailService } from '../mail/mail.service.js';
import { RateLimiterService } from '../auth/rate-limiter.service.js';
import { SessionsService } from '../auth/sessions.service.js';

const INVITATION_TTL_MS = 7 * 24 * 3600 * 1000;
const pgCode = (err: unknown) =>
  (err as { code?: string }).code ?? (err as { cause?: { code?: string } }).cause?.code;

@Injectable()
export class WorkspacesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly limiter: RateLimiterService,
    private readonly sessions: SessionsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async createWithOwner(
    tx: Tx,
    userId: string,
    name: string,
    slug?: string,
    opts: { isDemo?: boolean; maxConcurrentExecutions?: number } = {},
  ) {
    const finalSlug = slug ?? `${slugify(name).slice(0, 40)}-${randomBytes(3).toString('hex')}`;
    try {
      const [ws] = await tx
        .insert(workspaces)
        .values({
          name,
          slug: finalSlug,
          isDemo: opts.isDemo ?? false,
          ...(opts.maxConcurrentExecutions
            ? { maxConcurrentExecutions: opts.maxConcurrentExecutions }
            : {}),
        })
        .returning();
      await tx.insert(workspaceMembers).values({ workspaceId: ws!.id, userId, role: 'owner' });
      return ws!;
    } catch (err) {
      if (pgCode(err) === '23505')
        throw problems.conflict('slug-taken', 'That workspace slug is already in use.');
      throw err;
    }
  }

  async create(auth: AuthContext, body: { name: string; slug?: string }, req: FastifyRequest) {
    if (this.config.demo)
      throw demoRestricted('Creating additional workspaces is disabled in the public demo.');
    const ws = await this.database.transaction(async (tx) => {
      const created = await this.createWithOwner(tx, auth.userId, body.name, body.slug);
      await this.audit.record(
        {
          workspaceId: created.id,
          action: 'workspace.created',
          targetType: 'workspace',
          targetId: created.id,
        },
        req,
        tx,
      );
      return created;
    });
    return this.get({ workspaceId: ws.id, role: 'owner' });
  }

  async get(m: MembershipContext) {
    const [ws] = await this.database.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, m.workspaceId));
    if (!ws) throw problems.notFound('Workspace');
    const [c] = await this.database.db
      .select({ n: count() })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.workspaceId, ws.id));
    return {
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      role: m.role,
      maxConcurrentExecutions: ws.maxConcurrentExecutions,
      memberCount: Number(c?.n ?? 0),
      isDemo: ws.isDemo,
      createdAt: iso(ws.createdAt),
      updatedAt: iso(ws.updatedAt),
    };
  }

  async update(
    m: MembershipContext,
    body: { name?: string; maxConcurrentExecutions?: number },
    req: FastifyRequest,
  ) {
    if (this.config.demo && body.maxConcurrentExecutions !== undefined)
      throw demoRestricted('Execution limits are fixed in the public demo.');
    if (body.name === undefined && body.maxConcurrentExecutions === undefined) return this.get(m);
    await this.database.transaction(async (tx) => {
      await tx
        .update(workspaces)
        .set({ ...body, updatedAt: sql`now()` })
        .where(eq(workspaces.id, m.workspaceId));
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: 'workspace.updated',
          targetType: 'workspace',
          targetId: m.workspaceId,
          metadata: { fields: Object.keys(body) },
        },
        req,
        tx,
      );
    });
    return this.get(m);
  }

  async listMembers(workspaceId: string, executor: Executor = this.database.db) {
    const rows = await executor
      .select({
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        role: workspaceMembers.role,
        joinedAt: workspaceMembers.createdAt,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspaceId))
      .orderBy(asc(users.email));
    return rows.map((r) => ({ ...r, role: r.role as Role, joinedAt: iso(r.joinedAt) }));
  }

  private async memberRole(
    tx: Executor,
    workspaceId: string,
    userId: string,
  ): Promise<Role | null> {
    const [row] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      )
      .for('update');
    return (row?.role as Role | undefined) ?? null;
  }

  async updateMember(
    m: MembershipContext,
    auth: AuthContext,
    userId: string,
    role: Role,
    req: FastifyRequest,
  ) {
    if (userId === auth.userId) throw problems.forbidden('You cannot change your own role.');
    const allowed = assignableRoles(m.role);
    return this.database.transaction(async (tx) => {
      const current = await this.memberRole(tx, m.workspaceId, userId);
      if (!current) throw problems.notFound('Member');
      if (!allowed.includes(current) || !allowed.includes(role))
        throw problems.forbidden('You cannot assign this role.');
      await tx
        .update(workspaceMembers)
        .set({ role, updatedAt: sql`now()` })
        .where(
          and(eq(workspaceMembers.workspaceId, m.workspaceId), eq(workspaceMembers.userId, userId)),
        );
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: 'member.role_changed',
          targetType: 'user',
          targetId: userId,
          metadata: { from: current, to: role },
        },
        req,
        tx,
      );
      const members = await this.listMembers(m.workspaceId, tx);
      return members.find((x) => x.userId === userId)!;
    });
  }

  /** Members may leave; managers may remove members whose role they could assign. */
  async removeMember(m: MembershipContext, auth: AuthContext, userId: string, req: FastifyRequest) {
    await this.database.transaction(async (tx) => {
      const current = await this.memberRole(tx, m.workspaceId, userId);
      if (!current) throw problems.notFound('Member');
      if (current === 'owner')
        throw problems.conflict(
          'owner-cannot-leave',
          'Transfer ownership before removing the owner.',
        );
      if (userId !== auth.userId && !assignableRoles(m.role).includes(current))
        throw problems.forbidden();
      await tx
        .delete(workspaceMembers)
        .where(
          and(eq(workspaceMembers.workspaceId, m.workspaceId), eq(workspaceMembers.userId, userId)),
        );
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: userId === auth.userId ? 'member.left' : 'member.removed',
          targetType: 'user',
          targetId: userId,
          metadata: { role: current },
        },
        req,
        tx,
      );
    });
  }

  /**
   * Demotes the current owner to admin, then promotes the target, in one transaction (the
   * single-owner partial unique index forbids the reverse order). The acting user's privileges
   * shrink, so their session is rotated.
   */
  async transferOwnership(
    m: MembershipContext,
    auth: AuthContext,
    userId: string,
    req: FastifyRequest,
    reply: FastifyReply,
  ) {
    if (userId === auth.userId) throw problems.badRequest('You already own this workspace.');
    const members = await this.database.transaction(async (tx) => {
      const target = await this.memberRole(tx, m.workspaceId, userId);
      if (!target) throw problems.notFound('Member');
      await tx
        .update(workspaceMembers)
        .set({ role: 'admin', updatedAt: sql`now()` })
        .where(
          and(
            eq(workspaceMembers.workspaceId, m.workspaceId),
            eq(workspaceMembers.userId, auth.userId),
          ),
        );
      await tx
        .update(workspaceMembers)
        .set({ role: 'owner', updatedAt: sql`now()` })
        .where(
          and(eq(workspaceMembers.workspaceId, m.workspaceId), eq(workspaceMembers.userId, userId)),
        );
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: 'workspace.ownership_transferred',
          targetType: 'user',
          targetId: userId,
          metadata: { previousRole: target },
        },
        req,
        tx,
      );
      await this.sessions.revoke(auth.sessionId, 'privilege_change', auth.userId, tx);
      await this.sessions.create(auth.userId, req, reply, tx);
      return this.listMembers(m.workspaceId, tx);
    });
    return { items: members };
  }

  async listInvitations(workspaceId: string) {
    const rows = await this.database.db
      .select({
        id: workspaceInvitations.id,
        email: workspaceInvitations.email,
        role: workspaceInvitations.role,
        invitedBy: users.email,
        createdAt: workspaceInvitations.createdAt,
        expiresAt: workspaceInvitations.expiresAt,
      })
      .from(workspaceInvitations)
      .leftJoin(users, eq(users.id, workspaceInvitations.invitedBy))
      .where(
        and(
          eq(workspaceInvitations.workspaceId, workspaceId),
          isNull(workspaceInvitations.acceptedAt),
          isNull(workspaceInvitations.revokedAt),
          gt(workspaceInvitations.expiresAt, sql`now()`),
        ),
      )
      .orderBy(asc(workspaceInvitations.createdAt));
    return {
      items: rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), expiresAt: iso(r.expiresAt) })),
    };
  }

  async createInvitation(
    m: MembershipContext,
    auth: AuthContext,
    body: { email: string; role: 'admin' | 'developer' | 'viewer' },
    req: FastifyRequest,
  ) {
    if (this.config.demo) throw demoRestricted('Invitations are disabled in the public demo.');
    if (!assignableRoles(m.role).includes(body.role))
      throw problems.forbidden('You cannot invite with this role.');
    await this.limiter.consume('invitations', m.workspaceId, 30, 3600);
    const token = randomToken(32);
    const [ws] = await this.database.db
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, m.workspaceId));
    const invitation = await this.database.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: users.id })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(and(eq(workspaceMembers.workspaceId, m.workspaceId), eq(users.email, body.email)));
      if (existing) throw problems.conflict('already-member', 'This person is already a member.');
      // Expired-but-open invitations would block the unique index; retire them first.
      await tx
        .update(workspaceInvitations)
        .set({ revokedAt: sql`now()` })
        .where(
          and(
            eq(workspaceInvitations.workspaceId, m.workspaceId),
            eq(workspaceInvitations.email, body.email),
            isNull(workspaceInvitations.acceptedAt),
            isNull(workspaceInvitations.revokedAt),
            sql`${workspaceInvitations.expiresAt} <= now()`,
          ),
        );
      try {
        const [inv] = await tx
          .insert(workspaceInvitations)
          .values({
            workspaceId: m.workspaceId,
            email: body.email,
            role: body.role,
            tokenHash: sha256(token),
            invitedBy: auth.userId,
            expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
          })
          .returning();
        await this.audit.record(
          {
            workspaceId: m.workspaceId,
            action: 'invitation.created',
            targetType: 'invitation',
            targetId: inv!.id,
            metadata: { role: body.role },
          },
          req,
          tx,
        );
        return inv!;
      } catch (err) {
        if (pgCode(err) === '23505')
          throw problems.conflict(
            'invitation-exists',
            'An invitation for this email is already pending.',
          );
        throw err;
      }
    });
    const acceptUrl = `${this.config.PUBLIC_BASE_URL.replace(/\/$/, '')}/invitations/accept?token=${encodeURIComponent(token)}`;
    void this.mail.send({
      to: body.email,
      subject: `You are invited to ${ws?.name ?? 'a FlowForge workspace'}`,
      text: `${auth.displayName} invited you to join "${ws?.name ?? 'a workspace'}" on FlowForge as ${body.role}.\n\nAccept the invitation (valid for 7 days):\n${acceptUrl}\n`,
    });
    return {
      invitation: {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        invitedBy: auth.email,
        createdAt: iso(invitation.createdAt),
        expiresAt: iso(invitation.expiresAt),
      },
      acceptUrl,
    };
  }

  async revokeInvitation(m: MembershipContext, invitationId: string, req: FastifyRequest) {
    const rows = await this.database.db
      .update(workspaceInvitations)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(workspaceInvitations.id, invitationId),
          eq(workspaceInvitations.workspaceId, m.workspaceId),
          isNull(workspaceInvitations.acceptedAt),
          isNull(workspaceInvitations.revokedAt),
        ),
      )
      .returning({ id: workspaceInvitations.id });
    if (rows.length === 0) throw problems.notFound('Invitation');
    await this.audit.record(
      {
        workspaceId: m.workspaceId,
        action: 'invitation.revoked',
        targetType: 'invitation',
        targetId: invitationId,
      },
      req,
    );
  }

  async acceptInvitation(auth: AuthContext, token: string, req: FastifyRequest) {
    return this.database.transaction(async (tx) => {
      const [inv] = await tx
        .select()
        .from(workspaceInvitations)
        .where(
          and(
            eq(workspaceInvitations.tokenHash, sha256(token)),
            isNull(workspaceInvitations.acceptedAt),
            isNull(workspaceInvitations.revokedAt),
            gt(workspaceInvitations.expiresAt, sql`now()`),
          ),
        )
        .for('update');
      // An invitation is bound to its email address; a mismatch looks exactly like "not found".
      if (!inv || inv.email !== auth.email) throw problems.notFound('Invitation');
      try {
        await tx
          .insert(workspaceMembers)
          .values({ workspaceId: inv.workspaceId, userId: auth.userId, role: inv.role });
      } catch (err) {
        if (pgCode(err) === '23505')
          throw new ProblemError(
            409,
            'already-member',
            'You are already a member of this workspace.',
          );
        throw err;
      }
      await tx
        .update(workspaceInvitations)
        .set({ acceptedAt: sql`now()`, acceptedBy: auth.userId })
        .where(eq(workspaceInvitations.id, inv.id));
      await this.audit.record(
        {
          workspaceId: inv.workspaceId,
          action: 'invitation.accepted',
          targetType: 'invitation',
          targetId: inv.id,
          metadata: { role: inv.role },
        },
        req,
        tx,
      );
      const [ws] = await tx.select().from(workspaces).where(eq(workspaces.id, inv.workspaceId));
      return { id: ws!.id, name: ws!.name, slug: ws!.slug, role: inv.role as Role };
    });
  }

  /** Demo mode: guests join the seeded read-only showcase workspace as viewers. */
  async joinShowcase(tx: Tx, userId: string): Promise<void> {
    const [showcase] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.slug, this.config.DEMO_SHOWCASE_WORKSPACE_SLUG));
    if (!showcase) return;
    await tx
      .insert(workspaceMembers)
      .values({ workspaceId: showcase.id, userId, role: 'viewer' })
      .onConflictDoNothing();
  }

  async listForUser(userId: string) {
    const rows = await this.database.db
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
    return { items: rows.map((r) => ({ ...r, role: r.role as Role })) };
  }
}
