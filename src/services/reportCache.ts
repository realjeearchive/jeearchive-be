// =================================================================
// services/reportCache.ts
// Computed dashboard / snapshot per student, kept 10 min (plan step 4.2).
//
// Before: every dashboard open ran ~10+ queries, including a scan of all
// the student's practice attempts. Now a repeat open within 10 min is one
// Redis read and no DB queries.
//
// Anything that changes what the student would see clears it:
// test submit (API), test analytics saved (evaluation worker), practice
// submit (API), practice attempts written (submitChapterAttempt worker).
//
// Keys (studentId first, so all are on the student's dashboard node):
//   <sid>:report:ver        version, raised by every invalidate (1-day TTL)
//   <sid>:report:<name>     JSON {v, data}, 10-min TTL
// A value is only used if its v equals the current version, and only
// written if the version didn't change while it was being computed, so a
// slow request can't put pre-submit numbers back after an invalidate.
// =================================================================

import redisManager from "../lib/redisManager";
import { RedisScript } from "../lib/redisScript";
import { metrics } from "../lib/metrics";

export const REPORT_TTL_SECONDS = 600;
const VERSION_TTL_SECONDS = 24 * 3600;
export const REPORT_NAMES = ["dashboard", "snapshot"] as const;
export type ReportName = (typeof REPORT_NAMES)[number];

const keys = (studentId: string, name?: string) => ({
  ver: `${studentId}:report:ver`,
  data: `${studentId}:report:${name}`,
});

// KEYS: ver, data. ARGV: expectedVersion, json, ttl.
const SET_IF_VERSION = new RedisScript(`
local v = redis.call("GET", KEYS[1]) or "0"
if v ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[2], ARGV[2], "EX", tonumber(ARGV[3]))
return 1
`);

class ReportCache {
  private client(studentId: string) {
    return redisManager.getDashboardRedis(studentId);
  }

  /**
   * The cached report, or compute() it and cache the result. The value
   * returned is what JSON would carry (dates as strings), the same whether
   * it came from the cache or was just computed. Redis errors never fail
   * the request: it just computes.
   */
  async getOrCompute<T>(studentId: string, name: ReportName, compute: () => Promise<T>): Promise<any> {
    const k = keys(studentId, name);
    let version = "0";
    try {
      const [ver, raw] = (await this.client(studentId).mGet([k.ver, k.data])) as (string | null)[];
      version = ver ?? "0";
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached && String(cached.v) === version) {
          metrics.inc(`report.${name}.hit`);
          return cached.data;
        }
      }
    } catch (err: any) {
      console.error(`reportCache read failed (${name}):`, err?.message ?? err);
      metrics.inc(`report.${name}.miss`);
      return JSON.parse(JSON.stringify(await compute()));
    }

    metrics.inc(`report.${name}.miss`);
    const json = JSON.stringify(await compute());
    try {
      await SET_IF_VERSION.run(this.client(studentId), [k.ver, k.data], [
        version, `{"v":${JSON.stringify(version)},"data":${json}}`, REPORT_TTL_SECONDS,
      ]);
    } catch (err: any) {
      console.error(`reportCache write failed (${name}):`, err?.message ?? err);
    }
    return JSON.parse(json);
  }

  /** Drops the student's cached reports. Never throws. */
  async invalidate(studentId: string): Promise<void> {
    try {
      const k = keys(studentId);
      await this.client(studentId)
        .multi()
        .incr(k.ver)
        .expire(k.ver, VERSION_TTL_SECONDS)
        .del(REPORT_NAMES.map((n) => keys(studentId, n).data))
        .exec();
    } catch (err: any) {
      console.error("reportCache invalidate failed:", err?.message ?? err);
    }
  }
}

export const reportCache = new ReportCache();
