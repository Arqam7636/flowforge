import { Injectable, Logger } from '@nestjs/common';
import { problems } from '../common/problem.js';
import { RedisService } from '../redis/redis.service.js';

/**
 * Fixed-window counters in Redis, shared by every API replica. Used for limits that need a key
 * other than the client IP (e.g. per email, per webhook endpoint). Redis unavailability fails
 * open: Argon2 cost already bounds guessing speed, and locking every user out during a cache
 * outage would turn an infrastructure incident into a full authentication outage.
 */
@Injectable()
export class RateLimiterService {
  private readonly logger = new Logger(RateLimiterService.name);

  constructor(private readonly redis: RedisService) {}

  async consume(bucket: string, key: string, limit: number, windowSeconds: number): Promise<void> {
    const redisKey = `ff:rl:${bucket}:${key}`;
    let count: number;
    let ttl: number;
    try {
      const res = await this.redis.client
        .multi()
        .incr(redisKey)
        .expire(redisKey, windowSeconds, 'NX')
        .ttl(redisKey)
        .exec();
      count = Number(res?.[0]?.[1] ?? 0);
      ttl = Number(res?.[2]?.[1] ?? windowSeconds);
    } catch (err) {
      this.logger.warn(`rate limiter unavailable (failing open): ${(err as Error).message}`);
      return;
    }
    if (count > limit) throw problems.rateLimited(ttl > 0 ? ttl : windowSeconds);
  }
}
