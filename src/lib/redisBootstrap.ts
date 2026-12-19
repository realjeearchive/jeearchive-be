// =================================================================
// lib/redisBootstrap.ts
// Puts the REDIS_HOST node into the auth and/or dashboard hash rings
// at process startup (plan step 1.1).
//
// Before this, only some workers filled their rings; the API never did,
// so in the API every OTP, streak, cache and rate-limit call hit
// "No Redis instances available" until someone called the admin
// /api/redis/cluster/*/add route, and that had to be repeated after
// every deploy or restart.
// =================================================================

import redisManager from "./redisManager";
import { REDIS_HOST } from "../config/env";
import { RedisInstanceConfig } from "../types/redis.types";

export type RingName = "auth" | "dashboard";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ringOf(name: RingName) {
  return name === "auth" ? redisManager.authRing : redisManager.dashboardRing;
}

// True when the ring has at least one node and every client is connected.
export function isRingReady(name: RingName): boolean {
  const ring = ringOf(name);
  const nodes = ring.getActiveNodes();
  if (nodes.length === 0) return false;
  return nodes.every((config) => (ring.getClient(config) as any)?.isReady === true);
}

export function ringStatus(name: RingName) {
  const ring = ringOf(name);
  const nodes = ring.getActiveNodes();
  return {
    nodes: nodes.length,
    connected: nodes.filter((config) => (ring.getClient(config) as any)?.isReady === true).length,
  };
}

/**
 * Adds the REDIS_HOST node to the given rings. Safe to call more than once:
 * a ring that already holds this node is skipped.
 *
 * Retries with backoff (2 s, 4 s, ... capped at 30 s) until it succeeds or
 * `maxAttempts` is used up, then throws the last error.
 */
export async function ensureRedisRings(
  rings: RingName[],
  { maxAttempts = Infinity }: { maxAttempts?: number } = {},
): Promise<void> {
  if (!REDIS_HOST) {
    throw new Error("REDIS_HOST is not set: auth/dashboard Redis rings cannot start");
  }
  const config: RedisInstanceConfig = { type: 2, url: REDIS_HOST };

  for (const name of rings) {
    const ring = ringOf(name);
    for (let attempt = 1; ; attempt++) {
      if (ring.getConfigByIdentifier(config)) break; // already present
      try {
        if (name === "auth") await redisManager.addAuthInstances([{ ...config }]);
        else await redisManager.addDashboardInstances([{ ...config }]);
        console.info(`[redis] ${name} ring ready (attempt ${attempt})`);
        break;
      } catch (err: any) {
        if (attempt >= maxAttempts) throw err;
        const delay = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
        console.error(
          `[redis] ${name} ring connect failed (attempt ${attempt}): ${err?.message ?? err}. Retrying in ${delay / 1000}s`,
        );
        await sleep(delay);
      }
    }
  }
}
