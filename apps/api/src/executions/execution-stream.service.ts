import { SSE_EVENTS } from '@flowforge/contracts';
import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerResponse } from 'node:http';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { SessionsService } from '../auth/sessions.service.js';
import { problems } from '../common/problem.js';
import type { AuthContext, MembershipContext } from '../common/request-context.js';
import { MetricsService } from '../observability/metrics.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ExecutionsService } from './executions.service.js';

const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);
const BATCH = 200;
/** A client that lets this much unsent data pile up is disconnected instead of buffered. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const POLL_FALLBACK_MS = 2000;

/**
 * Server-Sent Events for one execution. The durable execution_events table is the only source
 * of data; Redis pub/sub merely wakes the stream early. Missed notifications therefore cost
 * latency (bounded by the poll fallback), never events.
 */
@Injectable()
export class ExecutionStreamService implements OnApplicationShutdown {
  private readonly logger = new Logger(ExecutionStreamService.name);
  private readonly open = new Set<() => void>();
  private readonly perUser = new Map<string, number>();

  constructor(
    private readonly executions: ExecutionsService,
    private readonly redis: RedisService,
    private readonly sessions: SessionsService,
    private readonly metrics: MetricsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private parseCursor(req: FastifyRequest): number {
    const header = req.headers['last-event-id'];
    const query = (req.query as Record<string, unknown> | undefined)?.after;
    const raw =
      typeof header === 'string' && header !== ''
        ? header
        : typeof query === 'string'
          ? query
          : '0';
    if (!/^\d{1,15}$/.test(raw))
      throw problems.badRequest('Last-Event-ID must be a non-negative integer.');
    return Number(raw);
  }

  async stream(
    req: FastifyRequest,
    reply: FastifyReply,
    auth: AuthContext,
    m: MembershipContext,
    executionId: string,
  ): Promise<void> {
    let cursor = this.parseCursor(req);
    const state = await this.executions.streamState(m.workspaceId, executionId);
    if (!state) throw problems.notFound('Execution');
    if (this.open.size >= this.config.SSE_MAX_CONNECTIONS) throw problems.rateLimited(5);
    const userCount = this.perUser.get(auth.userId) ?? 0;
    if (userCount >= this.config.SSE_MAX_CONNECTIONS_PER_USER) throw problems.rateLimited(5);

    reply.hijack();
    const res: ServerResponse = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-request-id': String(req.id),
      'x-content-type-options': 'nosniff',
    });
    res.write('retry: 3000\n\n');

    // Cursor outside retained history (or from the future): the client must reload the snapshot.
    const outOfRange =
      (cursor > 0 && state.minSeq !== null && cursor < state.minSeq - 1) || cursor > state.lastSeq;
    if (outOfRange) {
      res.end(
        `event: ${SSE_EVENTS.reset}\ndata: ${JSON.stringify({ reason: 'cursor-out-of-range', lastEventSeq: state.lastSeq })}\n\n`,
      );
      return;
    }

    this.perUser.set(auth.userId, userCount + 1);
    this.metrics.sseConnections.inc();
    let closed = false;
    let pumping = false;
    let pumpAgain = false;
    const timers: NodeJS.Timeout[] = [];

    const close = () => {
      if (closed) return;
      closed = true;
      for (const t of timers) clearInterval(t);
      unsubscribe();
      this.open.delete(close);
      const n = (this.perUser.get(auth.userId) ?? 1) - 1;
      if (n <= 0) this.perUser.delete(auth.userId);
      else this.perUser.set(auth.userId, n);
      this.metrics.sseConnections.dec();
      if (!res.writableEnded) res.end();
    };

    const write = (chunk: string): boolean => {
      if (closed) return false;
      res.write(chunk);
      if (res.writableLength > MAX_BUFFERED_BYTES) {
        this.logger.warn({ executionId }, 'SSE client too slow; closing');
        res.destroy();
        close();
        return false;
      }
      return true;
    };

    const pump = async (): Promise<void> => {
      if (closed) return;
      if (pumping) {
        pumpAgain = true;
        return;
      }
      pumping = true;
      try {
        do {
          pumpAgain = false;
          for (;;) {
            const events = await this.executions.eventsAfter(
              executionId,
              m.workspaceId,
              cursor,
              BATCH,
            );
            for (const ev of events) {
              if (
                !write(`id: ${ev.seq}\nevent: ${SSE_EVENTS.event}\ndata: ${JSON.stringify(ev)}\n\n`)
              )
                return;
              cursor = ev.seq;
            }
            if (events.length < BATCH) break;
          }
          const now = await this.executions.streamState(m.workspaceId, executionId);
          if (!now) return close();
          if (TERMINAL.has(now.status) && cursor >= now.lastSeq) {
            write(
              `event: ${SSE_EVENTS.end}\ndata: ${JSON.stringify({ status: now.status, lastEventSeq: cursor })}\n\n`,
            );
            return close();
          }
        } while (pumpAgain && !closed);
      } catch (err) {
        this.logger.warn({ executionId, err: (err as Error).message }, 'SSE pump failed; closing');
        close();
      } finally {
        pumping = false;
      }
    };

    const unsubscribe = this.redis.onExecutionEvent(executionId, () => void pump());
    this.open.add(close);
    res.on('close', close);
    timers.push(setInterval(() => void pump(), POLL_FALLBACK_MS));
    timers.push(
      setInterval(
        () => write(`event: ${SSE_EVENTS.heartbeat}\ndata: {}\n\n`),
        this.config.SSE_HEARTBEAT_SECONDS * 1000,
      ),
    );
    timers.push(
      setInterval(() => {
        void this.sessions.isActive(auth.sessionId).then((ok) => {
          if (!ok) close();
        });
      }, this.config.SSE_SESSION_RECHECK_SECONDS * 1000),
    );
    // Bounded lifetime: the browser's EventSource reconnects with Last-Event-ID.
    timers.push(setInterval(close, this.config.SSE_MAX_LIFETIME_SECONDS * 1000));
    for (const t of timers) t.unref();
    await pump();
  }

  onApplicationShutdown(): void {
    for (const close of [...this.open]) close();
  }
}
