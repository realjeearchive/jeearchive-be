import { PrismaClient } from "@prisma/client";
import { reportCache } from "./reportCache";
import { database } from "../lib/database";
import { analytics } from "../repositories/analytics.db";
import { submittedReportCache } from "./submittedReportCache";
import { questionMetaCache } from "./questionMetaCache";
import { evaluatePaper, EvaluatedReport, questionsFromMeta } from "./evaluate";

// ─────────────────────────────────────────────────────────────────────────────
// TestSyncService (the worker side of submit)
//
// Submit saved every answer (testQuestionAttemptStatus) and the time left.
//   1. Reads those answers back.
//   2. Builds the report with evaluatePaper(): the same function, with the
//      same inputs, that produced the report shown at submit (step 7.4).
//   3. analytics.persistTestAnalytics stores it (TestAttemptSummary,
//      SubjectTestResult[], QuestionTypeTestResult[], ChapterAnalytics, ...).
//   4. Drops the 1-hour report copy made at submit (step 1.5).
// ─────────────────────────────────────────────────────────────────────────────

class TestSyncService {
  private db: PrismaClient;

  constructor(db: PrismaClient) {
    this.db = db;
  }

  /**
   * The stored report of a submitted test, rebuilt from its saved answers.
   * null if the test doesn't exist.
   */
  async buildReport(
    testStatusId: string,
  ): Promise<{ report: EvaluatedReport; studentId: string; isAnalyzed: boolean } | null> {
    const test = await this.db.testStatus.findUnique({
      where: { id: testStatusId },
      select: {
        studentId: true,
        paperId: true,
        timeLeft: true,
        isAnalyzed: true,
        testQuestionStatus: {
          select: { questionId: true, userAnswer: true, timeSpent: true, isVisited: true, markedForReview: true },
        },
      },
    });
    if (!test) return null;

    const meta: any[] = await questionMetaCache.getPaper(test.paperId);
    if (!meta.length) throw new Error(`No questions found for paperId: ${test.paperId}`);

    const report = evaluatePaper({
      paperId: test.paperId,
      exam: meta[0].papers?.exam?.name,
      paperDuration: meta[0].papers?.totalDuration ?? null,
      timeLeft: test.timeLeft,
      questions: questionsFromMeta(meta),
      answers: test.testQuestionStatus,
    });
    return { report, studentId: test.studentId, isAnalyzed: test.isAnalyzed };
  }

  // ===========================================================================
  // PUBLIC — call right after finalSubmitTest completes
  // ===========================================================================
  async syncAfterSubmission(
    testStatusId: string,
    studentId: string,
  ): Promise<void> {
    try {
      console.log(`[TestSync] Starting sync for test ${testStatusId}`);

      const built = await this.buildReport(testStatusId);
      if (!built) {
        console.error(`[TestSync] testStatus ${testStatusId} not found`);
        return;
      }

      if (built.isAnalyzed) {
        console.log(
          `[TestSync] Test ${testStatusId} already analyzed, skipping`,
        );
        await submittedReportCache.delete(studentId, testStatusId);
        return;
      }

      // Writes: TestAttemptSummary, SubjectTestResult[], QuestionTypeTestResult[],
      //         ChapterAnalytics, SubjectAnalytics, ExamAnalytics,
      //         StudentOverallAnalytics, marks testStatus.isAnalyzed = true
      await analytics.persistTestAnalytics(testStatusId, studentId, built.report);
      console.log(
        `[TestSync] DB analytics persisted for test ${testStatusId}`,
      );

      // The report page reads the DB from now on.
      await submittedReportCache.delete(studentId, testStatusId);
      // The dashboard now includes this test (step 4.2).
      await reportCache.invalidate(studentId);
    } catch (err: any) {
      console.error(`[TestSync] Sync failed for test ${testStatusId}:`, err);
      throw err;
    }
  }

  // ===========================================================================
  // PUBLIC — run once to fix all existing unanalyzed completed tests
  // ===========================================================================
  async backfillUnanalyzedTests(
    studentId?: string,
  ): Promise<{ processed: number; failed: number }> {
    let processed = 0;
    let failed = 0;

    const whereClause: any = { isAnalyzed: false, status: "COMPLETED" };
    if (studentId) whereClause.studentId = studentId;

    const unanalyzed = await this.db.testStatus.findMany({
      where: whereClause,
      select: { id: true, studentId: true },
      orderBy: { created_at: "asc" },
    });

    console.info(`[TestSync] Backfilling ${unanalyzed.length} unanalyzed tests`);

    const CHUNK_SIZE = 10;
    for (let i = 0; i < unanalyzed.length; i += CHUNK_SIZE) {
      const chunk = unanalyzed.slice(i, i + CHUNK_SIZE);
      
      const chunkPromises = chunk.map(async (test) => {
        try {
          await this.syncAfterSubmission(test.id, test.studentId);
          processed++;
          console.log(`[TestSync] Backfilled ${test.id} (${processed}/${unanalyzed.length})`);
        } catch (err) {
          failed++;
          console.error(`[TestSync] Failed to backfill ${test.id}:`, err);
        }
      });

      await Promise.all(chunkPromises);
    }

    console.info(
      `[TestSync] Backfill done — processed: ${processed}, failed: ${failed}`,
    );
    return { processed, failed };
  }
}

export const testSyncService = new TestSyncService(database);
