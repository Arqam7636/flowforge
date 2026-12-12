import { routes } from '@flowforge/contracts';
import { Controller, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Endpoint, Input, type In } from '../common/contract.js';
import { requireAuth, requireMembership } from '../common/request-context.js';
import { MetricsService } from '../observability/metrics.service.js';
import { ExecutionStreamService } from './execution-stream.service.js';
import { ExecutionsService } from './executions.service.js';
import { StatsService } from './stats.service.js';

const idempotencyKey = (req: FastifyRequest) => {
  const v = req.headers['idempotency-key'];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
};

@Controller()
export class ExecutionsController {
  constructor(
    private readonly executions: ExecutionsService,
    private readonly stream: ExecutionStreamService,
    private readonly stats: StatsService,
    private readonly metrics: MetricsService,
  ) {}

  @Endpoint(routes.runWorkflow)
  async run(@Input() input: In<typeof routes.runWorkflow>, @Req() req: FastifyRequest) {
    const result = await this.executions.run(
      requireMembership(req),
      requireAuth(req),
      input.params.workflowId,
      input.body,
      idempotencyKey(req),
      req,
    );
    this.metrics.executionsCreated.inc({ trigger: 'manual' });
    return result;
  }

  @Endpoint(routes.listExecutions)
  list(@Input() input: In<typeof routes.listExecutions>, @Req() req: FastifyRequest) {
    return this.executions.list(requireMembership(req).workspaceId, input.query);
  }

  @Endpoint(routes.getExecution)
  get(@Input() input: In<typeof routes.getExecution>, @Req() req: FastifyRequest) {
    return this.executions.detail(requireMembership(req), input.params.executionId);
  }

  @Endpoint(routes.listExecutionNodes)
  nodes(@Input() input: In<typeof routes.listExecutionNodes>, @Req() req: FastifyRequest) {
    return this.executions.nodes(requireMembership(req), input.params.executionId);
  }

  @Endpoint(routes.listExecutionEvents)
  events(@Input() input: In<typeof routes.listExecutionEvents>, @Req() req: FastifyRequest) {
    return this.executions.events(
      requireMembership(req).workspaceId,
      input.params.executionId,
      input.query.after,
      input.query.limit,
    );
  }

  @Endpoint(routes.streamExecution)
  async streamExecution(
    @Input() input: In<typeof routes.streamExecution>,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    await this.stream.stream(
      req,
      reply,
      requireAuth(req),
      requireMembership(req),
      input.params.executionId,
    );
  }

  @Endpoint(routes.cancelExecution)
  cancel(@Input() input: In<typeof routes.cancelExecution>, @Req() req: FastifyRequest) {
    return this.executions.cancel(
      requireMembership(req),
      requireAuth(req),
      input.params.executionId,
      req,
    );
  }

  @Endpoint(routes.rerunExecution)
  async rerun(@Input() input: In<typeof routes.rerunExecution>, @Req() req: FastifyRequest) {
    const result = await this.executions.rerun(
      requireMembership(req),
      requireAuth(req),
      input.params.executionId,
      idempotencyKey(req),
      req,
    );
    this.metrics.executionsCreated.inc({ trigger: 'manual' });
    return result;
  }

  @Endpoint(routes.getOverview)
  overview(@Input() input: In<typeof routes.getOverview>, @Req() req: FastifyRequest) {
    return this.stats.overview(requireMembership(req).workspaceId, input.query.range);
  }
}
