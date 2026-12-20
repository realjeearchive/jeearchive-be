// =================================================================
// lib/redisBootstrap.ts
// Waits for the REDIS_HOST connection at process startup.
//
// Step 1.1 made every process fill its hash rings at startup; step 5.3
// replaced the rings with the single REDIS_HOST client from lib/redis.ts,
// which connects (and keeps retrying) on its own. Workers call this so they
// don't start consuming before Redis is reachable.
// =================================================================

import { REDIS_HOST } from "../config/env";
import { stateRedis } from "./redis";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function isRedisReady(): boolean {
  return stateRedis.isReady;
}

/**
 * Resolves once the REDIS_HOST client is connected. Checks with backoff
 * (2 s, 4 s, ... capped at 30 s); after `maxAttempts` checks it throws.
 */
export async function waitForRedis({ maxAttempts = Infinity }: { maxAttempts?: number } = {}): Promise<void> {
  if (!REDIS_HOST) throw new Error("REDIS_HOST is not set: Redis cannot start");
  for (let attempt = 1; ; attempt++) {
    if (stateRedis.isReady) {
      if (attempt > 1) console.info(`[redis] connected (check ${attempt})`);
      return;
    }
    if (attempt >= maxAttempts) throw new Error(`Redis (REDIS_HOST) not reachable after ${attempt} checks`);
    const delay = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
    console.error(`[redis] not connected yet (check ${attempt}). Checking again in ${delay / 1000}s`);
    await sleep(delay);
  }
}
