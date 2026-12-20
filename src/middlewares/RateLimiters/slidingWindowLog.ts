import { randomUUID } from "crypto";
import ApiError from "../../utils/ApiError";
import { redisConfig } from "../../lib/redis";
import redisManager from "../../lib/redisManager";
import { metrics } from "../../lib/metrics";
import { RateLimiter } from "../../interfaces/rateLimiterInterface";

export interface SlidingWindowOptions {
  /**
   * What to do when Redis is unavailable.
   * - "open"   (default): let the request through. Used for login/signup,
   *            which must keep working during a Redis outage.
   * - "closed": answer 503. Used for OTP verification: OTPs live in Redis,
   *            so verification can't work anyway, and an outage must not
   *            become a window for unlimited guesses.
   */
  onRedisError?: "open" | "closed";
  /** Rate-limit by client IP only, ignoring the body (e.g. Google login). */
  byIpOnly?: boolean;
  /** Rate-limit by the logged-in user (req.user); needs authMiddleware first. */
  byUser?: boolean;
}

export class SlidingWindowLog implements RateLimiter {
  private readonly onRedisError: "open" | "closed";
  private readonly byIpOnly: boolean;
  private readonly byUser: boolean;

  constructor(
    private readonly maxAttempts: number,
    private readonly windowSize: number, // seconds
    private readonly keyPrefix: string,
    options: SlidingWindowOptions = {},
  ) {
    this.onRedisError = options.onRedisError ?? "open";
    this.byIpOnly = options.byIpOnly ?? false;
    this.byUser = options.byUser ?? false;
  }

  private identifierOf(req: any): string | undefined {
    if (this.byUser) return req.user ? `user:${req.user}` : req.ip;
    if (this.byIpOnly) return req.ip;
    const email = req.body?.email;
    // Normalise so "A@x.com " and "a@x.com" share one window.
    if (typeof email === "string" && email.trim()) return email.trim().toLowerCase();
    const phone = req.body?.phoneNumber;
    if (phone) return String(phone).trim();
    return req.ip;
  }

  private redisDown(res: any, next: any, reason: unknown) {
    metrics.inc(`ratelimit.redisError.${this.keyPrefix}`);
    console.error(`Rate limiter (${this.keyPrefix}) unavailable:`, (reason as any)?.message ?? reason);
    if (this.onRedisError === "open") return next();
    return res
      .status(503)
      .json(new ApiError("Service temporarily unavailable. Please try again in a minute.", 503));
  }

  limit = async (req: any, res: any, next: any) => {
    const identifier = this.identifierOf(req);
    if (!identifier) {
      return next(new ApiError("Missing identifier for rate limiting", 400));
    }

    // Fail fast while Redis is reconnecting instead of queueing the request.
    if (!redisManager.isReady()) {
      return this.redisDown(res, next, "Redis (REDIS_HOST) is not connected");
    }

    let requestCount: number;
    let oldestMs: number | undefined;
    try {
      const redisClient = redisManager.getAuthRedis(identifier);
      const key = redisConfig.getRedisLimitKey(this.keyPrefix, identifier);
      const now = Date.now();
      const windowStart = now - this.windowSize * 1000;

      const results: any = await redisClient
        .multi()
        .zRemRangeByScore(key, 0, windowStart)
        .zCard(key)
        // Unique member: two requests in the same millisecond must both count.
        .zAdd(key, { score: now, value: `${now}-${randomUUID()}` })
        .expire(key, this.windowSize + 1)
        .zRangeWithScores(key, 0, 0)
        .exec();

      requestCount = Number(results?.[1] ?? 0); // requests before this one
      oldestMs = results?.[4]?.[0]?.score;
    } catch (error) {
      return this.redisDown(res, next, error);
    }

    // `>=`: with maxAttempts = 3 the 4th request in the window is blocked
    // (the old `>` let maxAttempts + 1 through).
    if (requestCount >= this.maxAttempts) {
      metrics.inc(`ratelimit.blocked.${this.keyPrefix}`);
      const retryAfterSec = oldestMs
        ? Math.max(1, Math.ceil((oldestMs + this.windowSize * 1000 - Date.now()) / 1000))
        : this.windowSize;
      res.setHeader("Retry-After", String(retryAfterSec));
      return res
        .status(429)
        .json(
          new ApiError(
            `Too many requests. Please try again in ${this.windowSize} seconds.`,
            429,
          ),
        );
    }

    return next();
  };
}
