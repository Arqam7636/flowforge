import { routes } from '@flowforge/contracts';
import { Controller, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Endpoint, Input, type In } from '../common/contract.js';
import { requireMembership } from '../common/request-context.js';
import { ResourcesService } from './resources.service.js';

@Controller()
export class ResourcesController {
  constructor(private readonly resources: ResourcesService) {}

  @Endpoint(routes.listNodeTypes)
  nodeTypes() {
    return this.resources.listNodeTypes();
  }

  @Endpoint(routes.listSchedules)
  schedules(@Req() req: FastifyRequest) {
    return this.resources.listSchedules(requireMembership(req).workspaceId);
  }

  @Endpoint(routes.updateSchedule)
  updateSchedule(@Input() input: In<typeof routes.updateSchedule>, @Req() req: FastifyRequest) {
    return this.resources.updateSchedule(
      requireMembership(req),
      input.params.scheduleId,
      input.body.enabled,
      req,
    );
  }

  @Endpoint(routes.listWebhooks)
  webhooks(@Req() req: FastifyRequest) {
    return this.resources.listWebhooks(requireMembership(req).workspaceId);
  }

  @Endpoint(routes.getWorkflowWebhook)
  workflowWebhook(
    @Input() input: In<typeof routes.getWorkflowWebhook>,
    @Req() req: FastifyRequest,
  ) {
    return this.resources.workflowWebhook(
      requireMembership(req).workspaceId,
      input.params.workflowId,
    );
  }

  @Endpoint(routes.updateWebhook)
  updateWebhook(@Input() input: In<typeof routes.updateWebhook>, @Req() req: FastifyRequest) {
    return this.resources.updateWebhook(
      requireMembership(req),
      input.params.webhookId,
      input.body.enabled,
      req,
    );
  }

  @Endpoint(routes.rotateWebhookSecret)
  rotate(@Input() input: In<typeof routes.rotateWebhookSecret>, @Req() req: FastifyRequest) {
    return this.resources.rotateWebhookSecret(requireMembership(req), input.params.webhookId, req);
  }

  @Endpoint(routes.listAuditLogs)
  audit(@Input() input: In<typeof routes.listAuditLogs>, @Req() req: FastifyRequest) {
    return this.resources.listAudit(requireMembership(req).workspaceId, input.query);
  }
}
