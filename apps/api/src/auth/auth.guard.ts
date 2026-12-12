import { hasPermission, type Role, type RouteContract } from '@flowforge/contracts';
import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { ROUTE_CONTRACT } from '../common/contract.js';
import { constantTimeEqual, csrfTokenFor } from '../common/crypto.js';
import { ProblemError, problems } from '../common/problem.js';
import { DatabaseService } from '../db/database.service.js';
import { workspaceMembers } from '../db/schema.js';
import { SessionsService } from './sessions.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Global guard implementing authentication, CSRF protection and workspace authorization for
 * every contract route. Authorization is derived only from the route contract's `permission`,
 * the central matrix and the caller's membership row — never from the request body.
 *
 * Non-members receive 404 (not 403) for workspace-scoped routes so that guessed workspace ids do
 * not reveal whether a workspace exists.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionsService,
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const route = this.reflector.get<RouteContract | undefined>(ROUTE_CONTRACT, ctx.getHandler());
    if (!route) return true;
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    const unsafe = !SAFE_METHODS.has(req.method);

    if (route.auth === 'webhook-signature') return true;
    if (unsafe) this.checkOrigin(req);
    if (route.auth === 'public') return true;

    const token = this.sessions.tokenFrom(req);
    const auth = token ? await this.sessions.resolve(token) : null;
    if (!auth) throw problems.unauthorized();
    req.auth = auth;

    if (unsafe) {
      const header = req.headers['x-csrf-token'];
      const expected = csrfTokenFor(this.config.SESSION_SECRET, auth.sessionId);
      if (typeof header !== 'string' || !constantTimeEqual(header, expected)) {
        throw new ProblemError(
          403,
          'csrf-token-invalid',
          'Missing or invalid X-CSRF-Token header.',
        );
      }
    }

    const params = (req.params ?? {}) as Record<string, string | undefined>;
    if (route.path.startsWith('/workspaces/{workspaceId}')) {
      const workspaceId = params.workspaceId;
      if (!workspaceId || !UUID.test(workspaceId)) throw problems.notFound('Workspace');
      const [member] = await this.database.db
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, auth.userId),
          ),
        )
        .limit(1);
      if (!member) throw problems.notFound('Workspace');
      req.membership = { workspaceId, role: member.role as Role };
      if (route.permission && !hasPermission(member.role as Role, route.permission))
        throw problems.forbidden();
    }
    return true;
  }

  /**
   * Browsers attach Origin to cross-origin and same-origin unsafe fetches. A present Origin (or,
   * failing that, Referer) must be ours. Requests without either come from non-browser clients,
   * which CSRF does not affect; they still need the session cookie + CSRF header.
   */
  private checkOrigin(req: FastifyRequest): void {
    const origin = req.headers.origin;
    let candidate: string | null = typeof origin === 'string' && origin !== 'null' ? origin : null;
    if (origin === 'null')
      throw new ProblemError(403, 'origin-not-allowed', 'Cross-origin request rejected.');
    if (!candidate && typeof req.headers.referer === 'string') {
      try {
        candidate = new URL(req.headers.referer).origin;
      } catch {
        throw new ProblemError(403, 'origin-not-allowed', 'Cross-origin request rejected.');
      }
    }
    if (candidate && !this.config.allowedOrigins.includes(candidate)) {
      throw new ProblemError(403, 'origin-not-allowed', 'Cross-origin request rejected.');
    }
  }
}
