import { ArgumentsHost, Catch, HttpException, Logger, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ProblemError } from './problem.js';

const FASTIFY_CODES: Record<string, ProblemError> = {
  FST_ERR_CTP_BODY_TOO_LARGE: new ProblemError(
    413,
    'payload-too-large',
    'The request body is too large.',
  ),
  FST_ERR_CTP_INVALID_MEDIA_TYPE: new ProblemError(
    415,
    'unsupported-media-type',
    'Use Content-Type: application/json.',
  ),
  FST_ERR_CTP_EMPTY_JSON_BODY: new ProblemError(
    400,
    'invalid-json',
    'The request body must be valid JSON.',
  ),
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: new ProblemError(
    400,
    'invalid-request',
    'Invalid Content-Length.',
  ),
};

const HTTP_CODES: Record<number, string> = {
  400: 'invalid-request',
  404: 'not-found',
  405: 'method-not-allowed',
  413: 'payload-too-large',
  415: 'unsupported-media-type',
};

function retryAfterOf(response: unknown): number {
  const v = (response as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
  return typeof v === 'number' ? v : 60;
}

/** Converts any thrown value into a ProblemError without exposing internals. */
export function toProblem(err: unknown): ProblemError {
  if (err instanceof ProblemError) return err;
  if (err instanceof HttpException) {
    const status = err.getStatus();
    if (status === 429)
      return toProblem({ statusCode: 429, retryAfterSeconds: retryAfterOf(err.getResponse()) });
    const code = HTTP_CODES[status] ?? (status >= 500 ? 'internal-error' : 'invalid-request');
    const detail =
      status >= 500
        ? 'An unexpected error occurred.'
        : status === 400
          ? 'The request could not be parsed.'
          : err.message;
    return new ProblemError(status, code, detail);
  }
  if (err && typeof err === 'object') {
    const e = err as { code?: string; statusCode?: number; message?: string };
    if (e.code && FASTIFY_CODES[e.code]) return FASTIFY_CODES[e.code]!;
    if (e.statusCode === 429) {
      const after = Number((e as { retryAfterSeconds?: number }).retryAfterSeconds ?? 60);
      return new ProblemError(429, 'rate-limited', 'Too many requests; retry later.', {
        retryAfterSeconds: after,
      });
    }
    if (e.statusCode === 400 && e.code?.startsWith('FST_')) {
      return new ProblemError(400, 'invalid-request', 'The request could not be parsed.');
    }
    if (e instanceof SyntaxError || e.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return new ProblemError(400, 'invalid-json', 'The request body must be valid JSON.');
    }
    if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
      return new ProblemError(e.statusCode, 'invalid-request', 'The request was rejected.');
    }
  }
  return new ProblemError(500, 'internal-error', 'An unexpected error occurred.');
}

export function sendProblem(reply: FastifyReply, req: FastifyRequest, problem: ProblemError): void {
  const body = problem.toBody(String(req.id), req.url.split('?')[0]);
  if (problem.status === 429 && typeof problem.extensions.retryAfterSeconds === 'number') {
    void reply.header('retry-after', String(Math.ceil(problem.extensions.retryAfterSeconds)));
  }
  if (problem.status === 401) void reply.header('www-authenticate', 'Cookie realm="flowforge"');
  void reply
    .status(problem.status)
    .header('content-type', 'application/problem+json; charset=utf-8')
    .send(body);
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemFilter');

  catch(err: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<FastifyRequest>();
    const reply = ctx.getResponse<FastifyReply>();
    const problem = toProblem(err);
    if (problem.status >= 500) {
      this.logger.error({ err, requestId: req.id }, 'unhandled error');
    }
    if (reply.sent || reply.raw.headersSent) return;
    sendProblem(reply, req, problem);
  }
}
