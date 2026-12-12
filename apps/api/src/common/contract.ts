import type { RouteContract } from '@flowforge/contracts';
import {
  applyDecorators,
  createParamDecorator,
  HttpCode,
  RequestMapping,
  RequestMethod,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { problems, type FieldError } from './problem.js';

export const ROUTE_CONTRACT = 'flowforge:route-contract';

const METHODS: Record<RouteContract['method'], RequestMethod> = {
  GET: RequestMethod.GET,
  POST: RequestMethod.POST,
  PUT: RequestMethod.PUT,
  PATCH: RequestMethod.PATCH,
  DELETE: RequestMethod.DELETE,
};

export function successStatus(route: RouteContract): number {
  return Number(Object.keys(route.responses)[0]);
}

/**
 * Binds a controller method to its contract: HTTP method + path, success status, and metadata the
 * auth guard / serializer / input decorator use. Paths come from the contract so the
 * implementation cannot drift from the OpenAPI document.
 */
export function Endpoint(route: RouteContract) {
  const path = route.path.replace(/\{(\w+)\}/g, ':$1');
  return applyDecorators(
    RequestMapping({ path, method: METHODS[route.method] }),
    HttpCode(successStatus(route)),
    SetMetadata(ROUTE_CONTRACT, route),
  );
}

export function zodIssues(error: z.ZodError, prefix: string): FieldError[] {
  return error.issues.slice(0, 50).map((i) => ({
    path: [prefix, ...i.path.map(String)].filter(Boolean).join('.'),
    message: i.message,
    code: i.code,
  }));
}

export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  value: unknown,
  where: string,
): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw problems.badRequest(`Invalid ${where}.`, zodIssues(result.error, where));
  return result.data;
}

export interface ParsedInput<R extends RouteContract> {
  params: R['params'] extends z.ZodType ? z.output<R['params']> : Record<string, never>;
  query: R['query'] extends z.ZodType ? z.output<R['query']> : Record<string, never>;
  body: R['body'] extends z.ZodType ? z.output<R['body']> : undefined;
}

/** Validates params, query and body against the route contract attached by @Endpoint. */
export const Input = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  const route = Reflect.getMetadata(ROUTE_CONTRACT, ctx.getHandler()) as RouteContract | undefined;
  if (!route) throw new Error('@Input() used on a handler without @Endpoint()');
  const req = ctx.switchToHttp().getRequest<FastifyRequest>();
  return {
    params: route.params ? parseOrThrow(route.params, req.params, 'path') : {},
    query: route.query ? parseOrThrow(route.query, req.query ?? {}, 'query') : {},
    body: route.body ? parseOrThrow(route.body, req.body ?? {}, 'body') : undefined,
  };
});

/** Infers the typed input of a route for handler signatures. */
export type In<R extends RouteContract> = ParsedInput<R>;
