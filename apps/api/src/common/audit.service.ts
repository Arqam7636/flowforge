import { Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { DatabaseService, type Executor } from '../db/database.service.js';
import { auditLogs } from '../db/schema.js';
import { clientIp } from './request-context.js';

export interface AuditEntry {
  workspaceId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  actorType?: 'user' | 'system' | 'webhook' | 'schedule';
  actorUserId?: string | null;
}

/**
 * Append-only audit trail. Callers pass identifiers and non-sensitive facts only; metadata never
 * contains secrets, tokens, passwords or credential material.
 */
@Injectable()
export class AuditService {
  constructor(private readonly database: DatabaseService) {}

  async record(
    entry: AuditEntry,
    req: FastifyRequest | null,
    executor: Executor = this.database.db,
  ): Promise<void> {
    await executor.insert(auditLogs).values({
      workspaceId: entry.workspaceId,
      action: entry.action,
      actorType: entry.actorType ?? (req?.auth ? 'user' : 'system'),
      actorUserId:
        entry.actorUserId !== undefined ? entry.actorUserId : (req?.auth?.userId ?? null),
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      metadata: entry.metadata ?? {},
      ipAddress: req ? clientIp(req) : null,
      requestId: req ? String(req.id) : null,
    });
  }
}
