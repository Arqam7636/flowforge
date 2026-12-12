import { routes } from '@flowforge/contracts';
import { Controller, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Endpoint, Input, type In } from '../common/contract.js';
import { requireAuth, requireMembership } from '../common/request-context.js';
import { WorkspacesService } from './workspaces.service.js';

@Controller()
export class WorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  @Endpoint(routes.listWorkspaces)
  list(@Req() req: FastifyRequest) {
    return this.workspaces.listForUser(requireAuth(req).userId);
  }

  @Endpoint(routes.createWorkspace)
  create(@Input() input: In<typeof routes.createWorkspace>, @Req() req: FastifyRequest) {
    return this.workspaces.create(requireAuth(req), input.body, req);
  }

  @Endpoint(routes.getWorkspace)
  get(@Req() req: FastifyRequest) {
    return this.workspaces.get(requireMembership(req));
  }

  @Endpoint(routes.updateWorkspace)
  update(@Input() input: In<typeof routes.updateWorkspace>, @Req() req: FastifyRequest) {
    return this.workspaces.update(requireMembership(req), input.body, req);
  }

  @Endpoint(routes.listMembers)
  async members(@Req() req: FastifyRequest) {
    return { items: await this.workspaces.listMembers(requireMembership(req).workspaceId) };
  }

  @Endpoint(routes.updateMember)
  updateMember(@Input() input: In<typeof routes.updateMember>, @Req() req: FastifyRequest) {
    return this.workspaces.updateMember(
      requireMembership(req),
      requireAuth(req),
      input.params.userId,
      input.body.role,
      req,
    );
  }

  @Endpoint(routes.removeMember)
  async removeMember(@Input() input: In<typeof routes.removeMember>, @Req() req: FastifyRequest) {
    await this.workspaces.removeMember(
      requireMembership(req),
      requireAuth(req),
      input.params.userId,
      req,
    );
  }

  @Endpoint(routes.transferOwnership)
  transfer(
    @Input() input: In<typeof routes.transferOwnership>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.workspaces.transferOwnership(
      requireMembership(req),
      requireAuth(req),
      input.body.userId,
      req,
      reply,
    );
  }

  @Endpoint(routes.listInvitations)
  invitations(@Req() req: FastifyRequest) {
    return this.workspaces.listInvitations(requireMembership(req).workspaceId);
  }

  @Endpoint(routes.createInvitation)
  invite(@Input() input: In<typeof routes.createInvitation>, @Req() req: FastifyRequest) {
    return this.workspaces.createInvitation(
      requireMembership(req),
      requireAuth(req),
      input.body,
      req,
    );
  }

  @Endpoint(routes.revokeInvitation)
  async revokeInvitation(
    @Input() input: In<typeof routes.revokeInvitation>,
    @Req() req: FastifyRequest,
  ) {
    await this.workspaces.revokeInvitation(requireMembership(req), input.params.invitationId, req);
  }

  @Endpoint(routes.acceptInvitation)
  accept(@Input() input: In<typeof routes.acceptInvitation>, @Req() req: FastifyRequest) {
    return this.workspaces.acceptInvitation(requireAuth(req), input.body.token, req);
  }
}
