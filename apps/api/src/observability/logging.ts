import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Writable } from 'node:stream';
import type { Params } from 'nestjs-pino';
import type { AppConfig } from '../config/config.js';

/**
 * Structured logging. Requests are logged with an explicit minimal serializer (method, path,
 * status, request id) instead of raw headers/bodies, so cookies, CSRF tokens, signatures and
 * query strings never reach logs. `redact` is a second line of defense for objects that callers
 * log explicitly.
 */
export const REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-csrf-token"]',
  'req.headers["x-flowforge-signature"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.token',
  '*.secret',
  '*.csrfToken',
  '*.data',
  '*.apiKey',
  '*.key',
  '*.ciphertext',
];

export function loggerOptions(config: AppConfig, destination?: Writable): Params {
  const options = {
    level: config.FLOWFORGE_ENV === 'test' && !destination ? 'silent' : config.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    genReqId: (req: IncomingMessage) => String(req.headers['x-request-id'] ?? ''),
    autoLogging: {
      ignore: (req: IncomingMessage) => req.url === '/healthz' || req.url === '/readyz',
    },
    serializers: {
      req: (req: { id?: string; method?: string; url?: string; raw?: IncomingMessage }) => ({
        id: req.id,
        method: req.method,
        path: (req.url ?? '').split('?')[0],
      }),
      res: (res: ServerResponse & { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
    customProps: (req: IncomingMessage) => ({ requestId: req.headers['x-request-id'] }),
    ...(config.FLOWFORGE_ENV === 'development' && process.stdout.isTTY && !destination
      ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
      : {}),
  };
  return { pinoHttp: destination ? [options, destination] : options };
}
