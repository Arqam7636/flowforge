/**
 * RFC 9457 problem details. Every error response leaving the API is built here so that shape,
 * content type and the absence of internals (stack traces, SQL) are guaranteed in one place.
 */
export interface FieldError {
  path: string;
  message: string;
  code?: string;
}

export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  code?: string;
  requestId?: string;
  errors?: FieldError[];
  [extension: string]: unknown;
}

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
    readonly extensions: Record<string, unknown> & { errors?: FieldError[] } = {},
  ) {
    super(detail ?? code);
    this.name = 'ProblemError';
  }

  toBody(requestId?: string, instance?: string): ProblemBody {
    return {
      type: `https://flowforge.invalid/problems/${this.code}`,
      title: TITLES[this.status] ?? 'Error',
      status: this.status,
      code: this.code,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(instance ? { instance } : {}),
      ...(requestId ? { requestId } : {}),
      ...this.extensions,
    };
  }
}

export const problems = {
  badRequest: (detail: string, errors?: FieldError[]) =>
    new ProblemError(400, 'invalid-request', detail, errors ? { errors } : {}),
  unauthorized: () => new ProblemError(401, 'unauthenticated', 'Authentication is required.'),
  forbidden: (detail = 'You do not have permission to perform this action.') =>
    new ProblemError(403, 'forbidden', detail),
  notFound: (what = 'Resource') => new ProblemError(404, 'not-found', `${what} not found.`),
  conflict: (code: string, detail: string, ext: Record<string, unknown> = {}) =>
    new ProblemError(409, code, detail, ext),
  tooLarge: (detail: string) => new ProblemError(413, 'payload-too-large', detail),
  unprocessable: (code: string, detail: string, ext: Record<string, unknown> = {}) =>
    new ProblemError(422, code, detail, ext),
  rateLimited: (retryAfterSeconds: number) =>
    new ProblemError(429, 'rate-limited', 'Too many requests; retry later.', { retryAfterSeconds }),
};
