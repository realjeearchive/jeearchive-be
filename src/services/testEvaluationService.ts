import { questionMetaCache } from "./questionMetaCache";
import { updatingDetails } from "../types/testStatus.types";
import { questionBitmapRegistry } from "./uniqueCountService";
import { evaluatePaper, EvaluatedReport, questionsFromMeta } from "./evaluate";

const SUBJECTS = new Set(["Mathematics", "Physics", "Chemistry"]);

/**
 * Submit-time evaluation. The marking itself is evaluatePaper() (step 7.4),
 * the same function the worker uses to build the stored report.
 */
class TestEvaluation {
  async evaluation(lastStatus: updatingDetails, studentId: string): Promise<EvaluatedReport> {
    try {
      // In memory after the first submit of this paper (step 4.1).
      const meta: any[] = await questionMetaCache.getPaper(lastStatus.paperId);
      if (!meta || meta.length === 0) {
        throw new Error(`No questions found for paperId: ${lastStatus.paperId}. Cannot evaluate test.`);
      }

      const report = evaluatePaper({
        paperId: lastStatus.paperId,
        exam: meta[0].papers?.exam?.name,
        paperDuration: meta[0].papers?.totalDuration ?? null,
        timeLeft: lastStatus.timeLeft,
        questions: questionsFromMeta(meta),
        answers: lastStatus.questionStatus ?? [],
      });

      // Unique-solved counts: every correctly answered question. Bonus
      // questions are "correct" for everyone (step 7.5), so not solved.
      const correctIds = report.finalVerdict
        .filter((q) => q.verdict === "correct" && !q.isBonus && q.subject && SUBJECTS.has(q.subject))
        .map((q) => q.questionId);
      if (correctIds.length > 0) {
        await questionBitmapRegistry.markAttemptedBatch(studentId, correctIds);
      }

      return report;
    } catch (err: any) {
      console.error("Error in test evaluation:", err);
      throw err;
    }
  }
}

export const testEvaluation = new TestEvaluation();
