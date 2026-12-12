import type { RouteContract } from '@flowforge/contracts';
import {
  Injectable,
  Logger,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { map, type Observable } from 'rxjs';
import type { z } from 'zod';
import { ROUTE_CONTRACT, successStatus } from './contract.js';
import { ProblemError } from './problem.js';

/**
 * Serializes every handler result through the contract's response schema. Zod objects strip
 * unknown keys, so internal fields (hashes, ciphertext, lease owners…) cannot leak even if a
 * handler returns a richer object by mistake. A mismatch is a server bug and yields a 500.
 */
@Injectable()
export class ContractSerializerInterceptor implements NestInterceptor {
  private readonly logger = new Logger(ContractSerializerInterceptor.name);
  constructor(private readonly reflector: Reflector) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const route = this.reflector.get<RouteContract | undefined>(ROUTE_CONTRACT, ctx.getHandler());
    if (!route || route.stream) return next.handle();
    const schema = route.responses[successStatus(route)] as z.ZodType | null | undefined;
    return next.handle().pipe(
      map((value: unknown) => {
        if (!schema) return undefined;
        const result = schema.safeParse(value);
        if (!result.success) {
          this.logger.error(
            { operation: route.operationId, issues: result.error.issues.slice(0, 5) },
            'response contract violation',
          );
          throw new ProblemError(500, 'internal-error', 'The server produced an invalid response.');
        }
        return result.data;
      }),
    );
  }
}
