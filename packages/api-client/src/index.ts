import createClient, { type Middleware } from 'openapi-fetch';
import type { components, paths } from './generated/schema.js';

export type { components, paths };
export type Schemas = components['schemas'];
export type ApiClient = ReturnType<typeof createApiClient>;

export interface ApiClientOptions {
  baseUrl?: string;
  /** Returns the CSRF token from /auth/me; sent on every state-changing request. */
  getCsrfToken?: () => string | null | undefined;
  fetch?: typeof fetch;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Creates a typed client for /api/v1. Cookies are always included (session auth); the CSRF
 * token is attached to unsafe methods. Errors are RFC 9457 problem details in `error`.
 */
export function createApiClient(options: ApiClientOptions = {}) {
  const client = createClient<paths>({
    baseUrl: options.baseUrl ?? '/api/v1',
    credentials: 'include',
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const csrf: Middleware = {
    onRequest({ request }) {
      if (!SAFE_METHODS.has(request.method)) {
        const token = options.getCsrfToken?.();
        if (token) request.headers.set('X-CSRF-Token', token);
      }
      return request;
    },
  };
  client.use(csrf);
  return client;
}
