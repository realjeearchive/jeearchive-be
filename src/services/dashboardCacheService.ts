import { cacheService } from "../lib/caching";
import { analytics } from "../repositories/analytics.db";
import { user } from "../repositories/user.db";
import { chapterWiseCacheService } from "./chapterWiseCacheService";
import { testEvaluation } from "./testEvaluationService";
import { questionBitmapRegistry } from "./uniqueCountService";

class DashboardCacheService {
  constructor() {}

  // =================================================================
  // ANALYTICS — Practice Wise Data
  // =================================================================
  async reddisPraticeWiseData(studentId: any) {
    try {
      const activeAttempts = await chapterWiseCacheService.getAllActiveAttempts(
        studentId,
      );

      const praticeWiseData = Object.entries(activeAttempts).flatMap(
        ([questionId, attempts]) =>
          attempts.map((attempt) => ({
            questionId,
            created_at: attempt.timestamp
              ? new Date(attempt.timestamp)
              : new Date(),
            questionData: {
              ...attempt,
              questionId: attempt.questionId ?? questionId,
              marks: attempt.marks ?? attempt.marksObtained ?? 0,
              positiveMarks: attempt.positiveMarks ?? 0,
              timeSpent: attempt.timeSpent ?? 0,
              type: attempt.type ?? attempt.questionType,
              examName: attempt.examName ?? attempt.exam ?? null,
              chapterId: attempt.chapterId ?? null,
            },
          })),
      );

      return { praticeWiseData };
    } catch (err: any) {
      console.error(err);
      throw err;
    }
  }

  // Autosave copies moved to services/autosaveStore.ts (step 1.4). Old
  // "<sid>:updateUpperLayer" / ":updateData" keys have no TTL and are no
  // longer read or written; step 5.1's cleanup removes them.
}

export const dashboardCacheService = new DashboardCacheService();
