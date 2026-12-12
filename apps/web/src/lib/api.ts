import { createApiClient, type Schemas } from '@flowforge/api-client';

export type { Schemas };
export type ProblemDetails = Schemas['ProblemDetails'];

let csrfToken: string | null = null;

/** Called whenever the server hands out a CSRF token (login, register, /auth/me, password change). */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export const api = createApiClient({ getCsrfToken: () => csrfToken });

/** Error carrying the RFC 9457 problem document returned by the API. */
export class ApiError extends Error {
  readonly status: number;
  readonly problem: ProblemDetails | null;

  constructor(status: number, problem: ProblemDetails | null, fallback: string) {
    super(problem?.detail ?? problem?.title ?? fallback);
    this.name = 'ApiError';
    this.status = status;
    this.problem = problem;
  }

  get code(): string | undefined {
    return this.problem?.code;
  }
}

function isProblem(value: unknown): value is ProblemDetails {
  return typeof value === 'object' && value !== null && 'status' in value && 'title' in value;
}

interface FetchResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/**
 * Unwraps an openapi-fetch result: returns the data or throws an ApiError. Network failures
 * (fetch rejects) surface as ApiError with status 0 so callers can show an offline state.
 */
export async function unwrap<T>(promise: Promise<FetchResult<T>>): Promise<T> {
  let result: FetchResult<T>;
  try {
    result = await promise;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(
      0,
      null,
      'Cannot reach the FlowForge API. Check your connection and try again.',
    );
  }
  if (result.response.ok) return result.data as T;
  const problem = isProblem(result.error) ? result.error : null;
  throw new ApiError(
    result.response.status,
    problem,
    `Request failed with status ${result.response.status}`,
  );
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Something went wrong.';
}

/** Field errors from a 400 problem document keyed by JSON path, for form display. */
export function fieldErrors(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError) || !err.problem?.errors) return {};
  return Object.fromEntries(
    err.problem.errors.map((e) => [e.path.replace(/^\//, '').replace(/\//g, '.'), e.message]),
  );
}
