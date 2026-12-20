// Step 5.3: the consistent-hash rings ("auth" and "dashboard") are gone.
// Since step 1.1 each ring held exactly one node, REDIS_HOST, so every key
// already lived on that one server; the rings only added two extra
// connections, an O(n) lookup on every call, and a KEYS * rebalance.
//
// The two getters stay so callers don't change: both return the one
// REDIS_HOST client (lib/redis.ts). The key argument is ignored. If one Redis
// is ever not enough, add sharding back here.
import { RedisClientType } from "redis";
import { stateRedis } from "./redis";

// Hides the password in redis://user:password@host URLs before logging.
export function redactUrl(url?: string): string {
  return (url ?? "").replace(/(\/\/[^:/@]*:)[^@]*@/, "$1***@");
}

const redisManager = {
  getAuthRedis(_key?: string): RedisClientType {
    return stateRedis;
  },
  getDashboardRedis(_key?: string): RedisClientType {
    return stateRedis;
  },
  /** True when the REDIS_HOST connection is up. */
  isReady(): boolean {
    return stateRedis.isReady;
  },
};

export default redisManager;
