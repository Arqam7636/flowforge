import { HttpException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { canonicalJson } from '@flowforge/workflow-schema';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseOrThrow } from '../../src/common/contract.js';
import { decodeCursor, encodeCursor, escapeLike } from '../../src/common/cursor.js';
import { durationMs, slugify, userRef } from '../../src/common/format.js';
import { ProblemError, problems } from '../../src/common/problem.js';
import { toProblem } from '../../src/common/problem.filter.js';
import {
  mapError,
  previewOutput,
  OUTPUT_PREVIEW_BYTES,
} from '../../src/executions/executions.service.js';
import { stripCredentials, triggerTypeOf, definitionHash } from '../../src/workflows/definition.js';

describe('cursor', () => {
  it('round-trips and rejects tampering', () => {
    const id = '01a2697e-cb9b-7f81-8be3-dbea5dab4cfa';
    expect(decodeCursor(encodeCursor('2026-01-01T00:00:00.000Z', id))).toEqual({
      sortValue: '2026-01-01T00:00:00.000Z',
      id,
    });
    expect(decodeCursor(undefined)).toBeNull();
    for (const bad of [
      'not-base64!!',
      Buffer.from('[1]').toString('base64url'),
      Buffer.from('["x","not-a-uuid"]').toString('base64url'),
      Buffer.from('{"a":1}').toString('base64url'),
    ]) {
      expect(() => decodeCursor(bad)).toThrow(ProblemError);
    }
  });

  it('escapes LIKE wildcards', () => {
    expect(escapeLike(`50%_off\\`)).toBe('50\\%\\_off\\\\');
  });
});

describe('problem mapping', () => {
  it('passes ProblemErrors through and builds RFC 9457 bodies', () => {
    const p = problems.conflict('draft-revision-conflict', 'stale', { currentRevision: 4 });
    expect(toProblem(p)).toBe(p);
    expect(p.toBody('req-1', '/x')).toMatchObject({
      status: 409,
      code: 'draft-revision-conflict',
      title: 'Conflict',
      currentRevision: 4,
      requestId: 'req-1',
      instance: '/x',
    });
  });

  it('maps framework errors to stable codes without leaking internals', () => {
    expect(toProblem(new NotFoundException('Cannot GET /x')).code).toBe('not-found');
    expect(toProblem(new PayloadTooLargeException()).code).toBe('payload-too-large');
    expect(toProblem(new HttpException('Unsupported', 415)).code).toBe('unsupported-media-type');
    expect(toProblem(new HttpException({ retryAfterSeconds: 7 }, 429))).toMatchObject({
      status: 429,
      extensions: { retryAfterSeconds: 7 },
    });
    expect(toProblem({ code: 'FST_ERR_CTP_BODY_TOO_LARGE', statusCode: 413 }).status).toBe(413);
    expect(toProblem({ statusCode: 429, retryAfterSeconds: 3 }).status).toBe(429);
    const internal = toProblem(new Error('relation "secret_table" does not exist'));
    expect(internal.status).toBe(500);
    expect(JSON.stringify(internal.toBody())).not.toContain('secret_table');
    expect(toProblem(new HttpException('boom', 503)).detail).toBe('An unexpected error occurred.');
  });

  it('reports Zod issues as field errors', () => {
    try {
      parseOrThrow(z.object({ name: z.string().min(2) }), { name: 'x' }, 'body');
      expect.unreachable();
    } catch (err) {
      expect((err as ProblemError).extensions.errors?.[0]).toMatchObject({ path: 'body.name' });
    }
  });
});

describe('formatting helpers', () => {
  it('slugifies names safely', () => {
    expect(slugify("Ada's Wörkspace!!")).toBe('ada-s-workspace');
    expect(slugify('!!!')).toBe('workspace');
    // Truncation at 40 chars must not leave a trailing dash; long dash runs stay linear-time.
    expect(slugify('a'.repeat(39) + ' b')).toBe('a'.repeat(39));
    expect(slugify('--x--')).toBe('x');
    const started = performance.now();
    expect(slugify('-'.repeat(100_000) + 'x')).toBe('x');
    expect(performance.now() - started).toBeLessThan(200);
    expect(slugify('x'.repeat(80))).toHaveLength(40);
  });
  it('computes durations and user refs', () => {
    expect(durationMs(new Date(1000), new Date(3500))).toBe(2500);
    expect(durationMs(null, new Date())).toBeNull();
    expect(userRef(null, 'a', 'b')).toBeNull();
  });
});

describe('execution output previews', () => {
  it('keeps small outputs and truncates large ones', () => {
    expect(previewOutput({ a: 1 })).toEqual({ output: { a: 1 }, truncated: false });
    expect(previewOutput(null)).toEqual({ output: null, truncated: false });
    const big = previewOutput({ s: 'x'.repeat(OUTPUT_PREVIEW_BYTES * 2) });
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.output as string)).toBeLessThanOrEqual(OUTPUT_PREVIEW_BYTES);
  });
  it('maps engine errors defensively', () => {
    expect(mapError(null)).toBeNull();
    expect(mapError({ code: 'http-503', message: 'unavailable' }, 'n1')).toEqual({
      code: 'http-503',
      message: 'unavailable',
      nodeId: 'n1',
    });
    expect(mapError({ weird: true })).toEqual({ code: 'error', message: 'error' });
  });
});

describe('definitions', () => {
  const def = {
    schemaVersion: 1,
    nodes: [
      { id: 'hook', type: 'webhook_trigger', typeVersion: 1, config: {} },
      {
        id: 'call',
        type: 'http_request',
        typeVersion: 1,
        config: { method: 'GET', url: 'http://x', credentialId: 'abc' },
      },
    ],
    edges: [],
  };
  it('strips credential references on export', () => {
    const { definition, required } = stripCredentials(def);
    expect(required).toEqual([{ nodeId: 'call', field: 'credentialId' }]);
    expect(JSON.stringify(definition)).not.toContain('credentialId');
    expect(def.nodes[1]!.config).toHaveProperty('credentialId');
  });
  it('detects trigger types and hashes canonically', () => {
    expect(triggerTypeOf(def)).toBe('webhook');
    expect(triggerTypeOf({ ...def, nodes: [] })).toBeNull();
    expect(definitionHash({ b: 1, a: 2 })).toBe(definitionHash({ a: 2, b: 1 }));
  });
  it('fingerprints idempotent requests independent of key order', () => {
    expect(canonicalJson({ workflowId: 'w', body: { input: { b: 1, a: 2 } } })).toBe(
      canonicalJson({ body: { input: { a: 2, b: 1 } }, workflowId: 'w' }),
    );
  });
});
