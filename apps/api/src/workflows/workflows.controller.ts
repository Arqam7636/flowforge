import { routes } from '@flowforge/contracts';
import { Controller, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Endpoint, Input, type In } from '../common/contract.js';
import { requireAuth, requireMembership } from '../common/request-context.js';
import { WorkflowsService } from './workflows.service.js';

@Controller()
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Endpoint(routes.listWorkflows)
  list(@Input() input: In<typeof routes.listWorkflows>, @Req() req: FastifyRequest) {
    return this.workflows.list(requireMembership(req).workspaceId, input.query);
  }

  @Endpoint(routes.createWorkflow)
  create(@Input() input: In<typeof routes.createWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.create(requireMembership(req), requireAuth(req), input.body, req);
  }

  @Endpoint(routes.importWorkflow)
  importWorkflow(@Input() input: In<typeof routes.importWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.importDocument(requireMembership(req), requireAuth(req), input.body, req);
  }

  @Endpoint(routes.getWorkflow)
  get(@Input() input: In<typeof routes.getWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.detail(requireMembership(req).workspaceId, input.params.workflowId);
  }

  @Endpoint(routes.updateWorkflow)
  update(@Input() input: In<typeof routes.updateWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.update(requireMembership(req), input.params.workflowId, input.body, req);
  }

  @Endpoint(routes.saveDraft)
  saveDraft(@Input() input: In<typeof routes.saveDraft>, @Req() req: FastifyRequest) {
    return this.workflows.saveDraft(
      requireMembership(req),
      requireAuth(req),
      input.params.workflowId,
      input.body,
    );
  }

  @Endpoint(routes.validateWorkflow)
  validate(@Input() input: In<typeof routes.validateWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.validateStored(
      requireMembership(req),
      input.params.workflowId,
      input.body.definition,
    );
  }

  @Endpoint(routes.publishWorkflow)
  publish(@Input() input: In<typeof routes.publishWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.publish(
      requireMembership(req),
      requireAuth(req),
      input.params.workflowId,
      input.body.revision,
      req,
    );
  }

  @Endpoint(routes.listVersions)
  versions(@Input() input: In<typeof routes.listVersions>, @Req() req: FastifyRequest) {
    return this.workflows.listVersions(requireMembership(req).workspaceId, input.params.workflowId);
  }

  @Endpoint(routes.getVersion)
  version(@Input() input: In<typeof routes.getVersion>, @Req() req: FastifyRequest) {
    return this.workflows.getVersion(
      requireMembership(req).workspaceId,
      input.params.workflowId,
      input.params.version,
    );
  }

  @Endpoint(routes.restoreVersion)
  restore(@Input() input: In<typeof routes.restoreVersion>, @Req() req: FastifyRequest) {
    return this.workflows.restoreVersion(
      requireMembership(req),
      requireAuth(req),
      input.params.workflowId,
      input.params.version,
      input.body.revision,
      req,
    );
  }

  @Endpoint(routes.duplicateWorkflow)
  duplicate(@Input() input: In<typeof routes.duplicateWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.duplicate(
      requireMembership(req),
      requireAuth(req),
      input.params.workflowId,
      input.body.name,
      req,
    );
  }

  @Endpoint(routes.exportWorkflow)
  exportWorkflow(@Input() input: In<typeof routes.exportWorkflow>, @Req() req: FastifyRequest) {
    return this.workflows.exportDocument(
      requireMembership(req).workspaceId,
      input.params.workflowId,
    );
  }
}
