// =================================================================
// services/otpStore.ts
// Email OTPs (signup + forgot password), plan step 2.6.
//
// Keys on the email's auth-ring node (same as before, so OTPs sent by an
// older deploy still verify):
//   OTP:<email>        the 6-digit code, TTL = OTP_EXPIRE_TIME
//   OTP:<email>:tries  wrong-guess counter, same TTL
//
// - At most MAX_TRIES checks per code. The counter is incremented *before*
//   comparing, so parallel requests can't sneak extra guesses in; when it
//   passes the limit the code is deleted and a new one must be requested.
// - Constant-time comparison (crypto.timingSafeEqual).
// - A correct code can be used once: only the request that actually deletes
//   it succeeds.
// =================================================================

import crypto from "crypto";
import redisManager from "../lib/redisManager";
import { redisConfig } from "../lib/redis";

export const OTP_MAX_TRIES = 5;

const triesKey = (email: string) => `${redisConfig.getRedisEmailKey(email)}:tries`;

const digest = (s: string) => crypto.createHash("sha256").update(s).digest();

export function otpMatches(stored: string, given: unknown): boolean {
  if (typeof given !== "string" && typeof given !== "number") return false;
  return crypto.timingSafeEqual(digest(stored), digest(String(given).trim()));
}

export type OtpCheck =
  | { ok: true }
  | { ok: false; reason: "expired" | "wrong" | "too_many_tries"; triesLeft: number };

export const otpStore = {
  async save(email: string, otp: string | number, ttlSeconds: number): Promise<void> {
    const redis = redisManager.getAuthRedis(email);
    await redis
      .multi()
      .setEx(redisConfig.getRedisEmailKey(email), ttlSeconds, String(otp))
      .del(triesKey(email))
      .exec();
  },

  async verify(email: string, given: unknown): Promise<OtpCheck> {
    const redis = redisManager.getAuthRedis(email);
    const key = redisConfig.getRedisEmailKey(email);
    const tKey = triesKey(email);

    // Count the attempt first (and give the counter the code's lifetime).
    const [stored, tries, ttl] = (await redis
      .multi()
      .get(key)
      .incr(tKey)
      .ttl(key)
      .exec()) as unknown as [string | null, number, number];

    if (!stored) {
      await redis.del(tKey);
      return { ok: false, reason: "expired", triesLeft: 0 };
    }
    // Every time, not only on the first try (step 5.1): if that one EXPIRE
    // was lost, the counter used to live forever.
    if (Number(ttl) > 0) await redis.expire(tKey, Number(ttl));

    if (Number(tries) > OTP_MAX_TRIES) {
      await redis.del([key, tKey]);
      return { ok: false, reason: "too_many_tries", triesLeft: 0 };
    }

    if (!otpMatches(stored, given)) {
      const triesLeft = OTP_MAX_TRIES - Number(tries);
      if (triesLeft <= 0) await redis.del([key, tKey]);
      return { ok: false, reason: triesLeft <= 0 ? "too_many_tries" : "wrong", triesLeft: Math.max(0, triesLeft) };
    }

    // Single use: only the request that deletes the code wins.
    const deleted = await redis.del(key);
    await redis.del(tKey);
    return deleted === 1 ? { ok: true } : { ok: false, reason: "expired", triesLeft: 0 };
  },
};

/** Message for a failed check. */
export function otpFailureMessage(check: Exclude<OtpCheck, { ok: true }>): string {
  if (check.reason === "too_many_tries") return "Too many wrong attempts. Please request a new OTP.";
  if (check.reason === "wrong") return `OTP is invalid. ${check.triesLeft} attempt(s) left.`;
  return "OTP is expired or invalid";
}
