import { createHash } from "crypto";
import redisManager from "../../lib/redisManager";
import { metrics } from "../../lib/metrics";
import ApiError from "../../utils/ApiError";
import { RateLimiter } from "../../interfaces/rateLimiterInterface";
import { BucketLimit } from "../../config/rateLimits";

// Token bucket in one atomic Lua call. Millisecond precision so slow refill
// rates (one token every 10-20 s) work. Returns {allowed, msUntilNextToken}.
const SCRIPT = `
local data = redis.call("HMGET", KEYS[1], "t", "ts")
local capacity = tonumber(ARGV[1])
local perMs = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local ttlMs = tonumber(ARGV[4])

local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end

tokens = math.min(capacity, tokens + math.max(0, now - ts) * perMs)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call("HSET", KEYS[1], "t", tostring(tokens), "ts", tostring(now))
redis.call("PEXPIRE", KEYS[1], ttlMs)

local waitMs = 0
if allowed == 0 then
  waitMs = math.ceil((1 - tokens) / perMs)
end
return {allowed, waitMs}
`;
const SCRIPT_SHA = createHash("sha1").update(SCRIPT).digest("hex");

export class TokenBucket implements RateLimiter {
  private readonly capacity: number;
  private readonly tokensPerMs: number;
  private readonly ttlMs: number;

  /**
   * @param place  unique name of the route; part of the Redis key and metrics
   * @param limit  `burst` requests at once, then one every `everySec` seconds
   *               (see config/rateLimits.ts)
   */
  constructor(private readonly place: string, limit: BucketLimit) {
    this.capacity = limit.burst;
    this.tokensPerMs = 1 / (limit.everySec * 1000);
    // A full bucket needs no state, so keys expire once they would be full again.
    this.ttlMs = Math.ceil(limit.burst * limit.everySec * 1000) + 60_000;
  }

  limit = async (req: any, res: any, next: any) => {
    let allowed = 1;
    let waitMs = 0;
    try {
      // authMiddleware sets req.user to the student/user id *string*, so
      // `req.user.id` was always undefined and every request fell back to
      // req.ip — the load balancer's IP — putting all users in one shared
      // bucket (e.g. one getPaper per 2s for the whole site).
      const userId =
        (typeof req.user === "string" ? req.user : req.user?.id) || req.ip;
      // Redis reconnecting: allow at once instead of queueing the command
      // until it's back (a request used to hang for minutes; step 5.3).
      if (!redisManager.isReady()) throw new Error("Redis (REDIS_HOST) is not connected");
      const redisClient = redisManager.getAuthRedis(userId);
      const key = `rl:tb:${this.place}:${userId}`;
      const args = {
        keys: [key],
        arguments: [
          String(this.capacity),
          String(this.tokensPerMs),
          String(Date.now()),
          String(this.ttlMs),
        ],
      };

      let reply: any;
      try {
        // Sends only the 40-char hash instead of the whole script each time.
        reply = await redisClient.evalSha(SCRIPT_SHA, args);
      } catch (err: any) {
        if (!String(err?.message ?? "").includes("NOSCRIPT")) throw err;
        reply = await redisClient.eval(SCRIPT, args); // also caches the script
      }
      allowed = Number(reply?.[0] ?? 1);
      waitMs = Number(reply?.[1] ?? 0);
    } catch (err: any) {
      // Fail open: these routes are all behind auth, and a Redis hiccup
      // must not block autosaves or page loads.
      metrics.inc("ratelimit.failOpen");
      console.error(`Rate limit check failed (${this.place}), allowing:`, err?.message ?? err);
      return next();
    }

    if (allowed !== 1) {
      metrics.inc(`ratelimit.blocked.${this.place}`);
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(waitMs / 1000))));
      return res.status(429).json(new ApiError("Too many requests. Please wait.", 429));
    }
    return next();
  };
}
