// =================================================================
// services/practiceFlushService.ts
// Writes a student's pending practice attempts to the DB (plan step 3.4).
// Used by the submitChapterAttempt worker: per message (default) and by a
// one-minute sweep (write-behind, PRACTICE_DB_INTERVAL_SEC).
// =================================================================

import { analytics } from "../repositories/analytics.db";
import { chapterWiseCacheService, PendingAttempt, practiceDbIntervalMs } from "./chapterWiseCacheService";
import { reportCache } from "./reportCache";

class PracticeFlushService {
  /**
   * Writes everything the student has waiting in Redis, plus `extra` (the
   * queue message's own attempt, in case Redis lost it), in one transaction.
   * Each attempt is written once however often this runs. Throws if another
   * flush for the student is running (the caller retries).
   */
  async flushStudent(studentId: string, extra: PendingAttempt[] = []): Promise<number> {
    const release = await chapterWiseCacheService.lock(studentId);
    if (!release) throw new Error(`Practice flush already running for student ${studentId}`);
    try {
      let pending: Awaited<ReturnType<typeof chapterWiseCacheService.readPending>> = { attempts: [], counts: {} };
      try {
        pending = await chapterWiseCacheService.readPending(studentId);
      } catch (err: any) {
        if (!extra.length) throw err;
        console.error("Practice readPending failed, writing the message only:", err?.message ?? err);
      }
      const written = await analytics.persistPracticeAttempts(studentId, [...pending.attempts, ...extra]);
      if (Object.keys(pending.counts).length) await chapterWiseCacheService.trimPending(studentId, pending.counts);
      // A dashboard computed between the DB write and the trim counted these
      // twice; drop it (step 4.2). Never throws.
      if (written > 0 || Object.keys(pending.counts).length) await reportCache.invalidate(studentId);

      // Untrack, then re-track if something arrived meanwhile. The API adds
      // the attempt before tracking it, so no attempt is left untracked.
      await chapterWiseCacheService.clearDirty(studentId);
      if (await chapterWiseCacheService.hasPending(studentId)) {
        await chapterWiseCacheService.markDirty(studentId, Date.now());
      }
      return written;
    } finally {
      await release();
    }
  }
}

export const practiceFlushService = new PracticeFlushService();

/**
 * Runs every minute in the submitChapterAttempt worker. Writes students
 * whose oldest waiting attempt is older than PRACTICE_DB_INTERVAL_SEC (or
 * any waiting student when it is 0, e.g. right after switching it off).
 * Returns how many attempts were written.
 */
export async function sweepDuePractice(now: number = Date.now(), limit = 200): Promise<number> {
  const due = await chapterWiseCacheService.dueForFlush(now - practiceDbIntervalMs(), limit);
  let written = 0;
  for (const studentId of due) {
    try {
      written += await practiceFlushService.flushStudent(studentId);
    } catch (err: any) {
      console.error(`Practice sweep: student ${studentId} not flushed this round:`, err?.message ?? err);
    }
  }
  return written;
}
