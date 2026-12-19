// =================================================================
// services/autosaveFlushService.ts
// Writes the Redis copy of an in-progress test to the DB (plan step 1.4).
// Called by the updateTestDetails worker for every autosave message.
// =================================================================

import { autosaveStore } from "./autosaveStore";
import { testStatus } from "../repositories/testStatus.db";

export type FlushResult =
  | "flushed" // changed questions written to the DB
  | "nothing" // the DB already has everything (e.g. a retried or duplicate message)
  | "fallback"; // no usable Redis copy: caller should apply the message itself

class AutosaveFlushService {
  /**
   * @param messageSeq seq the API assigned to this autosave (undefined for
   *   messages published before step 1.4).
   */
  async flush(studentId: string, testId: string, messageSeq?: number): Promise<FlushResult> {
    const peek = await autosaveStore.read(studentId, testId);
    // No copy (Redis down/expired, or an old message): use the message itself.
    // A copy older than this message means Redis lost data: same.
    if (!peek || (messageSeq !== undefined && peek.seq < messageSeq)) return "fallback";
    if (peek.submitted) return "nothing";
    if (peek.seq <= peek.flushedSeq) return "nothing";

    const release = await autosaveStore.lock(studentId, testId);
    // Another flush of this test is running and may have read the copy
    // before this message's changes: throw so the runner retries in 10 s.
    if (!release) throw new Error(`Autosave flush already running for test ${testId}`);

    try {
      // Re-read under the lock so we write the very latest state.
      const snap = await autosaveStore.read(studentId, testId);
      if (!snap || snap.submitted || snap.seq <= snap.flushedSeq) return "nothing";

      const changed = [...snap.questions.values()].filter((q) => q.seq > snap.flushedSeq);
      await testStatus.updatingTestDetails({
        testId,
        userId: studentId,
        paperId: snap.meta.paperId,
        timeLeft: snap.meta.timeLeft,
        activeSection: snap.meta.activeSection as any,
        activeQuestionId: snap.meta.activeQuestionId as any,
        state: snap.meta.state as any,
        created_at: undefined as any,
        timeStamp: undefined as any,
        questionStatus: changed.map(({ seq: _seq, ...q }) => q) as any,
      });
      await autosaveStore.markFlushed(studentId, testId, snap.seq);
      return "flushed";
    } finally {
      await release();
    }
  }
}

export const autosaveFlushService = new AutosaveFlushService();
