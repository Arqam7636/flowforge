import type { Role } from '@flowforge/contracts';
import type { FastifyRequest } from 'fastify';

export interface AuthContext {
  userId: string;
  email: string;
  displayName: string;
  userCreatedAt: Date;
  sessionId: string;
  sessionExpiresAt: Date;
}

export interface MembershipContext {
  workspaceId: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
    membership?: MembershipContext;
    /** Raw body bytes, captured only for the webhook ingress route. */
    rawBody?: Buffer;
  }
}

export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new Error('route is missing session authentication');
  return req.auth;
}

export function requireMembership(req: FastifyRequest): MembershipContext {
  if (!req.membership) throw new Error('route is missing workspace authorization');
  return req.membership;
}

export function clientIp(req: FastifyRequest): string | null {
  // req.ip honours trustProxy, which is only enabled when TRUST_PROXY=true.
  return req.ip || null;
}

export function userAgent(req: FastifyRequest): string | null {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' ? ua.slice(0, 512) : null;
}
