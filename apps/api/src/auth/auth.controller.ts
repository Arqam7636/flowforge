import { routes } from '@flowforge/contracts';
import { Controller, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Endpoint, Input, type In } from '../common/contract.js';
import { iso } from '../common/format.js';
import { problems } from '../common/problem.js';
import { requireAuth } from '../common/request-context.js';
import { AuthService } from './auth.service.js';
import { SessionsService } from './sessions.service.js';

@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionsService,
  ) {}

  @Endpoint(routes.register)
  register(
    @Input() input: In<typeof routes.register>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.auth.register(input.body, req, reply);
  }

  @Endpoint(routes.login)
  login(
    @Input() input: In<typeof routes.login>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.auth.login(input.body, req, reply);
  }

  @Endpoint(routes.logout)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    await this.auth.logout(requireAuth(req), req, reply);
  }

  @Endpoint(routes.me)
  me(@Req() req: FastifyRequest) {
    const auth = requireAuth(req);
    return this.auth.currentUser(auth.userId, auth.sessionId, auth.sessionExpiresAt);
  }

  @Endpoint(routes.changePassword)
  changePassword(
    @Input() input: In<typeof routes.changePassword>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.auth.changePassword(requireAuth(req), input.body, req, reply);
  }

  @Endpoint(routes.requestPasswordReset)
  async requestPasswordReset(
    @Input() input: In<typeof routes.requestPasswordReset>,
    @Req() req: FastifyRequest,
  ) {
    await this.auth.requestReset(input.body.email, req);
  }

  @Endpoint(routes.resetPassword)
  async resetPassword(@Input() input: In<typeof routes.resetPassword>, @Req() req: FastifyRequest) {
    await this.auth.resetPassword(input.body, req);
  }

  @Endpoint(routes.listSessions)
  async listSessions(@Req() req: FastifyRequest) {
    const auth = requireAuth(req);
    const rows = await this.sessions.listActive(auth.userId);
    return {
      items: rows.map((s) => ({
        id: s.id,
        current: s.id === auth.sessionId,
        createdAt: iso(s.createdAt),
        lastSeenAt: iso(s.lastSeenAt),
        expiresAt: iso(s.idleExpiresAt),
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
      })),
    };
  }

  @Endpoint(routes.revokeSession)
  async revokeSession(
    @Input() input: In<typeof routes.revokeSession>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const auth = requireAuth(req);
    const revoked = await this.sessions.revoke(input.params.sessionId, 'user_revoked', auth.userId);
    if (!revoked) throw problems.notFound('Session');
    if (input.params.sessionId === auth.sessionId) this.sessions.clearCookie(reply);
  }
}
