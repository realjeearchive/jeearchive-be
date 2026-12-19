import { createHash, randomUUID } from "crypto";
import { analytics } from "../../repositories/analytics.db";
import { chapterWiseCacheService, PendingAttempt } from "../../services/chapterWiseCacheService";
import { practiceFlushService } from "../../services/practiceFlushService";
import { metrics } from "../../lib/metrics";
import { MqClient, startConsumer } from "../consumerRunner";

// Stable id for a message queued before step 3.4 (no attemptId), so a
// redelivered copy is recognised and not counted twice.
const legacyId = (data: any, publishedAt?: number) => {
  if (publishedAt === undefined) return randomUUID();
  const h = createHash("sha256").update(JSON.stringify(data) + "|" + publishedAt).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

export class SubmitChapterAttemptConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "SubmitChapterAttemptConsumer",
      queue: "submitChapterAttempt_queue",
      handler: async (data, ctx) => {
        if (!data?.studentId || !data?.questionId) return;

        if (!data.attemptId) {
          // Queued before 3.4: its attempt is in the old-format Redis key.
          // Write the message itself and drop that key, as the old worker did.
          await analytics.persistPracticeAttempts(data.studentId, [
            { ...data, attemptId: legacyId(data, ctx.publishedAt), timestamp: ctx.publishedAt ?? Date.now() },
          ]);
          await chapterWiseCacheService.deleteAttemptData(data.studentId, data.questionId);
          metrics.inc("practice.flush.legacy");
          return;
        }

        // Writes everything this student has waiting (usually just this
        // attempt) in one transaction; the message's copy covers a Redis loss.
        const written = await practiceFlushService.flushStudent(data.studentId, [data as PendingAttempt]);
        metrics.inc("practice.flush.attempts", written);
      },
    });
  }
}
