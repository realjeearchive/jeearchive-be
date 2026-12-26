// =================================================================
// services/emailCounter.ts
// How many emails went out today (UTC day, like Brevo's daily limit and the
// sender's own counters). The worker sends them, so the count is kept in
// Redis where the API (the admin's Tools page) can read it. Never throws:
// counting must not fail an email.
// =================================================================

import { stateRedis } from "../lib/redis";

const DAY_TTL_SEC = 3 * 86400;
const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const key = (kind: "sent" | "failed", d: Date) => `email:${kind}:${utcDay(d)}`;

export async function countEmail(kind: "sent" | "failed", now = new Date()): Promise<void> {
  try {
    const k = key(kind, now);
    await stateRedis.multi().incr(k).expire(k, DAY_TTL_SEC).exec();
  } catch (err: any) {
    console.warn(`[email] could not count a ${kind} email:`, err?.message ?? err);
  }
}

/** null when Redis can't be read. */
export async function emailCountsToday(now = new Date()): Promise<{ sent: number; failed: number } | null> {
  try {
    const [sent, failed] = await Promise.all([stateRedis.get(key("sent", now)), stateRedis.get(key("failed", now))]);
    return { sent: Number(sent ?? 0), failed: Number(failed ?? 0) };
  } catch {
    return null;
  }
}
