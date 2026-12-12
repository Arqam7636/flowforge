import { Module, type DynamicModule } from '@nestjs/common';
import type { Writable } from 'node:stream';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { AuthController } from './auth/auth.controller.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { PasswordsService } from './auth/passwords.service.js';
import { RateLimiterService } from './auth/rate-limiter.service.js';
import { SessionsService } from './auth/sessions.service.js';
import { AuditService } from './common/audit.service.js';
import { keyringProvider } from './common/keyring.provider.js';
import { ProblemFilter } from './common/problem.filter.js';
import { ContractSerializerInterceptor } from './common/serialize.interceptor.js';
import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { CredentialsController } from './credentials/credentials.controller.js';
import { CredentialsService } from './credentials/credentials.service.js';
import { DatabaseModule } from './db/database.module.js';
import { ExecutionStreamService } from './executions/execution-stream.service.js';
import { ExecutionsController } from './executions/executions.controller.js';
import { ExecutionsService } from './executions/executions.service.js';
import { StatsService } from './executions/stats.service.js';
import { MailService } from './mail/mail.service.js';
import { loggerOptions } from './observability/logging.js';
import { MetricsService } from './observability/metrics.service.js';
import { RedisModule } from './redis/redis.module.js';
import { ResourcesController } from './resources/resources.controller.js';
import { ResourcesService } from './resources/resources.service.js';
import { WebhookIngressController } from './webhooks/webhook-ingress.controller.js';
import { WebhookSecretsService } from './webhooks/webhook-secrets.service.js';
import { WorkflowsController } from './workflows/workflows.controller.js';
import { WorkflowsService } from './workflows/workflows.service.js';
import { WorkspacesController } from './workspaces/workspaces.controller.js';
import { WorkspacesService } from './workspaces/workspaces.service.js';

/**
 * A single application module: the API is one bounded context and splitting it into many Nest
 * modules would only add import ceremony. Controllers are grouped by resource on disk.
 */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig, logDestination?: Writable): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        DatabaseModule,
        RedisModule,
        LoggerModule.forRoot(loggerOptions(config, logDestination)),
      ],
      controllers: [
        AuthController,
        WorkspacesController,
        WorkflowsController,
        ExecutionsController,
        CredentialsController,
        ResourcesController,
        WebhookIngressController,
      ],
      providers: [
        keyringProvider,
        MetricsService,
        AuditService,
        MailService,
        RateLimiterService,
        PasswordsService,
        SessionsService,
        AuthService,
        WorkspacesService,
        WorkflowsService,
        WebhookSecretsService,
        ExecutionsService,
        ExecutionStreamService,
        StatsService,
        CredentialsService,
        ResourcesService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_INTERCEPTOR, useClass: ContractSerializerInterceptor },
        { provide: APP_FILTER, useClass: ProblemFilter },
      ],
    };
  }
}
