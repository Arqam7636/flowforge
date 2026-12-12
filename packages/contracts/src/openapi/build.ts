import { z } from 'zod';
import { routes, type RouteContract } from '../routes.js';

type JsonSchema = Record<string, unknown>;
const uri = (id: string) => `#/components/schemas/${id}`;

function strip(schema: JsonSchema): JsonSchema {
  const { $schema: _s, $id: _i, ...rest } = schema;
  return rest;
}

function idOf(schema: z.ZodType): string | undefined {
  return (z.globalRegistry.get(schema) as { id?: string } | undefined)?.id;
}

/** Inline conversion with an empty metadata registry, so no $defs/$refs are produced. */
function inline(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const { $defs: _d, ...rest } = strip(
    z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io,
      unrepresentable: 'any',
      metadata: z.registry<{ id?: string }>(),
    }) as JsonSchema,
  );
  return rest;
}

function toSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const id = idOf(schema);
  return id ? { $ref: uri(id) } : inline(schema, io);
}

function parameters(r: RouteContract): JsonSchema[] {
  const out: JsonSchema[] = [];
  for (const [location, obj] of [
    ['path', r.params],
    ['query', r.query],
  ] as const) {
    if (!obj) continue;
    for (const [name, prop] of Object.entries(obj.shape)) {
      const schema = inline(prop as z.ZodType, 'input');
      out.push({
        name,
        in: location,
        required: location === 'path' || !(prop as z.ZodType).safeParse(undefined).success,
        schema,
        ...(schema.description ? { description: schema.description } : {}),
      });
    }
  }
  for (const [name, h] of Object.entries(r.headers ?? {})) {
    out.push({
      name,
      in: 'header',
      required: h.required ?? false,
      description: h.description,
      schema: { type: 'string' },
    });
  }
  return out;
}

const problem = { 'application/problem+json': { schema: { $ref: uri('ProblemDetails') } } };
const statusText: Record<number, string> = {
  400: 'Invalid request',
  401: 'Not authenticated',
  403: 'Forbidden',
  404: 'Not found',
  409: 'Conflict',
  413: 'Payload too large',
  422: 'Unprocessable (e.g. workflow validation failed)',
  429: 'Rate limited',
};

export function buildOpenApi(version: string): JsonSchema {
  const requestIds = new Set<string>();
  const paths: Record<string, Record<string, unknown>> = {};

  for (const r of Object.values(routes) as RouteContract[]) {
    const responses: Record<string, unknown> = {};
    for (const [status, schema] of Object.entries(r.responses)) {
      if (r.stream) {
        responses[status] = {
          description: 'text/event-stream',
          content: { 'text/event-stream': { schema: { type: 'string' } } },
        };
      } else {
        responses[status] = schema
          ? {
              description: 'Success',
              content: { 'application/json': { schema: toSchema(schema, 'output') } },
            }
          : { description: 'Success (no content)' };
      }
    }
    for (const status of [...(r.errors ?? []), ...(r.auth === 'session' ? [401] : [])]) {
      responses[String(status)] ??= {
        description: statusText[status] ?? 'Error',
        content: problem,
      };
    }
    responses.default = { description: 'Unexpected error', content: problem };

    const op: Record<string, unknown> = {
      operationId: r.operationId,
      summary: r.summary,
      tags: [r.tag],
      parameters: parameters(r),
      responses,
      security: r.auth === 'session' ? [{ sessionCookie: [] }] : [],
    };
    if (r.permission) op['x-required-permission'] = r.permission;
    if (r.body) {
      const id = idOf(r.body);
      if (id) requestIds.add(id);
      op.requestBody = {
        required: true,
        content: { 'application/json': { schema: toSchema(r.body, 'input') } },
      };
    }
    (paths[r.path] ??= {})[r.method.toLowerCase()] = op;
  }

  const gen = (io: 'input' | 'output') =>
    (
      z.toJSONSchema(z.globalRegistry, {
        target: 'draft-2020-12',
        io,
        uri,
        unrepresentable: 'any',
      }) as { schemas: Record<string, JsonSchema> }
    ).schemas;
  const inputs = gen('input');
  const outputs = gen('output');
  const schemas: Record<string, JsonSchema> = {};
  for (const id of Object.keys(outputs).sort()) {
    schemas[id] = strip(requestIds.has(id) ? inputs[id]! : outputs[id]!);
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'FlowForge API',
      version,
      description:
        'Control-plane REST API. Authenticate with the session cookie set by /auth/login; send the CSRF token from /auth/me as X-CSRF-Token on state-changing requests. Errors use RFC 9457 problem details.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers: [{ url: '/api/v1' }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
    components: {
      schemas,
      securitySchemes: {
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'ff_session' },
      },
    },
  };
}
