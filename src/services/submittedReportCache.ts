// =================================================================
// services/submittedReportCache.ts
// The report computed in the submit request, kept for 1 h (step 1.5) so
// the report page can show it before the worker has built the analytics.
//
// Replaces the TTL-less "<sid>:<testId>:<created_at>" keys and the
// "<sid>:testUpperLayer" index, which read paths used to pretend a test
// was COMPLETED. The DB is now COMPLETED when submit returns, so only the
// report itself needs a short-lived copy.
// =================================================================

import redisManager from "../lib/redisManager";

const TTL_SECONDS = 3600;
const keyFor = (studentId: string, testId: string) => `${studentId}:submittedReport:${testId}`;

class SubmittedReportCache {
  async set(studentId: string, testId: string, report: unknown) {
    await redisManager
      .getDashboardRedis(studentId)
      .set(keyFor(studentId, testId), JSON.stringify(report), { EX: TTL_SECONDS });
  }

  async get(studentId: string, testId: string): Promise<any | null> {
    try {
      const raw = await redisManager.getDashboardRedis(studentId).get(keyFor(studentId, testId));
      return raw ? JSON.parse(String(raw)) : null;
    } catch (err: any) {
      console.error("submittedReportCache.get failed:", err?.message ?? err);
      return null;
    }
  }

  async delete(studentId: string, testId: string) {
    try {
      await redisManager.getDashboardRedis(studentId).del(keyFor(studentId, testId));
    } catch (err: any) {
      console.error("submittedReportCache.delete failed:", err?.message ?? err);
    }
  }
}

export const submittedReportCache = new SubmittedReportCache();
