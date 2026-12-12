import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { Injectable } from '@nestjs/common';

/**
 * Prometheus metrics. Labels are bounded: route templates (not raw URLs), methods, status
 * classes and fixed outcome enums — never ids, emails or workflow names.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequests = new Counter({
    name: 'flowforge_api_http_requests_total',
    help: 'HTTP requests handled by the API.',
    labelNames: ['method', 'route', 'status_class'] as const,
    registers: [this.registry],
  });

  readonly httpDuration = new Histogram({
    name: 'flowforge_api_http_request_duration_seconds',
    help: 'HTTP request duration.',
    labelNames: ['method', 'route', 'status_class'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  readonly httpErrors = new Counter({
    name: 'flowforge_api_http_errors_total',
    help: 'HTTP responses with status >= 500.',
    labelNames: ['method', 'route'] as const,
    registers: [this.registry],
  });

  readonly sseConnections = new Gauge({
    name: 'flowforge_api_sse_connections',
    help: 'Open Server-Sent Events connections.',
    registers: [this.registry],
  });

  readonly authFailures = new Counter({
    name: 'flowforge_api_auth_failures_total',
    help: 'Rejected authentication attempts.',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly webhookDeliveries = new Counter({
    name: 'flowforge_api_webhook_deliveries_total',
    help: 'Webhook ingress outcomes.',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  readonly executionsCreated = new Counter({
    name: 'flowforge_api_executions_created_total',
    help: 'Executions created by the API.',
    labelNames: ['trigger'] as const,
    registers: [this.registry],
  });

  readonly dbPool = new Gauge({
    name: 'flowforge_api_db_pool_connections',
    help: 'PostgreSQL pool connections by state.',
    labelNames: ['state'] as const,
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: 'flowforge_api_' });
  }
}
