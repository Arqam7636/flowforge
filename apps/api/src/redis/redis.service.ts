import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

export const EXECUTION_EVENTS_CHANNEL = 'ff:execution-events';

type Listener = (executionId: string) => void;

/**
 * One command connection plus one lazily-created subscriber connection that fans execution-event
 * wake-ups out to in-process listeners (SSE streams). Pub/sub is only a hint: listeners always
 * re-read the durable execution_events table.
 */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  readonly client: Redis;
  private subscriber: Redis | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.client = new Redis(config.REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
      lazyConnect: false,
    });
    this.client.on('error', (err: Error) => this.logger.warn(`redis error: ${err.message}`));
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }

  /** Best-effort notification after a commit that wrote execution events. */
  async publishExecutionEvent(executionId: string): Promise<void> {
    try {
      await this.client.publish(EXECUTION_EVENTS_CHANNEL, executionId);
    } catch (err) {
      // Durable state is already committed; SSE readers poll as a fallback.
      this.logger.warn(`publish execution event failed: ${(err as Error).message}`);
    }
  }

  onExecutionEvent(executionId: string, listener: Listener): () => void {
    this.ensureSubscriber();
    let set = this.listeners.get(executionId);
    if (!set) {
      set = new Set();
      this.listeners.set(executionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(executionId);
    };
  }

  private ensureSubscriber(): void {
    if (this.subscriber) return;
    const sub = new Redis(this.config.REDIS_URL, { maxRetriesPerRequest: null });
    sub.on('error', (err: Error) => this.logger.warn(`redis subscriber error: ${err.message}`));
    sub.on('message', (_channel: string, message: string) => {
      for (const l of this.listeners.get(message) ?? []) l(message);
    });
    void sub
      .subscribe(EXECUTION_EVENTS_CHANNEL)
      .catch((err: Error) => this.logger.warn(`subscribe failed: ${err.message}`));
    this.subscriber = sub;
  }

  async onApplicationShutdown(): Promise<void> {
    this.subscriber?.disconnect();
    this.client.disconnect();
  }
}
