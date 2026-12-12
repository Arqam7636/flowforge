import { routes } from '@flowforge/contracts';
import { Controller, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Endpoint, Input, type In } from '../common/contract.js';
import { requireAuth, requireMembership } from '../common/request-context.js';
import { CredentialsService } from './credentials.service.js';

@Controller()
export class CredentialsController {
  constructor(private readonly credentials: CredentialsService) {}

  @Endpoint(routes.listCredentials)
  list(@Req() req: FastifyRequest) {
    return this.credentials.list(requireMembership(req).workspaceId);
  }

  @Endpoint(routes.createCredential)
  create(@Input() input: In<typeof routes.createCredential>, @Req() req: FastifyRequest) {
    return this.credentials.create(requireMembership(req), requireAuth(req), input.body, req);
  }

  @Endpoint(routes.updateCredential)
  update(@Input() input: In<typeof routes.updateCredential>, @Req() req: FastifyRequest) {
    return this.credentials.update(
      requireMembership(req),
      input.params.credentialId,
      input.body,
      req,
    );
  }

  @Endpoint(routes.revokeCredential)
  revoke(@Input() input: In<typeof routes.revokeCredential>, @Req() req: FastifyRequest) {
    return this.credentials.revoke(requireMembership(req), input.params.credentialId, req);
  }
}
