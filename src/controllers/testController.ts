import { updatingTestDetailsProducer } from "../rabbitmq/producers/updateTestDetails-producer";
import { paperListCache } from "../services/paperListCache";
import { database } from "../lib/database";
import { canOpenPaper, PAPER_NOT_AVAILABLE } from "../utils/paperVisibility";
import { testStatus, displayStatus } from "../repositories/testStatus.db";
import { updatingDetails } from "../types/testStatus.types";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { AttemptStatus, ExamName } from "@prisma/client";
import {
  detailsFromFrontend,
  questionDetailsFromFrontend,
} from "../types/update.types";
import { testEvaluationProducer } from "../rabbitmq/producers/testEvalution-producer";
import { testEvaluation } from "../services/testEvaluationService";
import { submittedReportCache } from "../services/submittedReportCache";
import { metrics } from "../lib/metrics";
import { autosaveStore, autosaveDbIntervalMs } from "../services/autosaveStore";
import { reportCache } from "../services/reportCache";
import { encryptPayload } from "../utils/encryption";
class TestController {
  constructor() {}

  // ── Creating new test ────────────────────────────────────────────
  public createTestStatus = async (req: any, res: any) => {
    const { paperId } = req.body;
    const userId = req.user;

    try {
      // Admin phase 1: Draft and Hidden papers can't be started by students.
      if (typeof paperId === "string" && !(await canOpenPaper(database, paperId, req.type))) {
        return res.status(404).json(new ApiError(PAPER_NOT_AVAILABLE));
      }
      const testStatusDetails = await testStatus.startNewTestSession(
        userId,
        paperId,
      );

      return res
        .status(200)
        .json(new ApiResponse("Test Details", encryptPayload(testStatusDetails)));
    } catch (err: any) {
      return res.status(500).json(new ApiError("Error in Creating Test", err));
    }
  };

  // ── Getting questions + merging the Redis autosave copy on top ──
  public gettingQuestionAndDetails = async (req: any, res: any) => {
    const { testStatusId } = req.query;
    const userId = req.user;

    try {
      if (!testStatusId) {
        return res.status(400).json(new ApiError("testStatusId is required"));
      }

      // Latest autosaves live in Redis first (the worker writes them to the
      // DB shortly after), so overlay them: a reload or a second device must
      // show every saved answer, not only what the worker has written so far.
      let autosaved = null;
      try {
        autosaved = await autosaveStore.read(userId, String(testStatusId));
      } catch (err: any) {
        console.error("Autosave copy unavailable, serving DB data:", err?.message ?? err);
      }

      const dbSessionData = await testStatus.getSessionData(
        testStatusId,
        userId,
        autosaved,
      );

      if (!dbSessionData) {
        return res.status(404).json(new ApiError("Test session not found"));
      }

      return res
        .status(200)
        .json(new ApiResponse("Your question + test result", encryptPayload(dbSessionData)));
    } catch (err: any) {

      console.error(err) ; 
      return res
        .status(500)
        .json(new ApiError("Error in getting question details", err));
    }
  };

  // ── Saving in-progress update → queue + Redis ────────────────────
  public updatingTheDetails = async (req: any, res: any) => {
    const {
      testId,
      paperId,
      timeLeft,
      created_at,
      timeStamp,
      state,
      activeSection,
      activeQuestionId,
      questionsById,
    }: detailsFromFrontend = req.body;
    const userId = req.user;

    try {
      const questionStatusArray = Object.values(questionsById || {}).map(
        (q: questionDetailsFromFrontend & { timeSpent?: number }) => {
          const userAnswer = Array.isArray(q.userAnswer) ? q.userAnswer.map(String) : [];
          return {
            isVisited: !!q.isVisited,
            markedForReview: !!q.markedForReview,
            questionId: q.questionId,
            userAnswer,
            // The frontend sends `timeSpent`; reading only `timeSpentSeconds`
            // stored 0 for every autosaved question.
            timeSpent: Number(q.timeSpent ?? q.timeSpentSeconds ?? 0) || 0,
            // "answeredAndMarked" has an answer too, so it counts as answered.
            status: userAnswer.length > 0 ? AttemptStatus.answered : AttemptStatus.notAnswered,
          };
        },
      );

      const details: updatingDetails = {
        testId,
        userId,
        paperId,
        timeLeft,
        activeQuestionId,
        activeSection,
        created_at,
        timeStamp,
        state,
        questionStatus: questionStatusArray,
      };

      // ── 1. Merge into the cumulative Redis copy (gets a seq) ───
      const now = Date.now();
      let seq: number | null | undefined;
      let flushedAt = 0;
      try {
        const saved = await autosaveStore.saveDetailed(
          userId,
          testId,
          { paperId, timeLeft, activeSection, activeQuestionId, state },
          questionStatusArray,
          now,
        );
        seq = saved ? saved.seq : null;
        flushedAt = saved?.flushedAt ?? 0;
      } catch (err: any) {
        // Redis down: the queue message alone still carries this delta.
        console.error("Autosave Redis save failed, queue only:", err?.message ?? err);
      }
      if (seq === null) {
        // Already submitted: a late autosave must not change anything.
        return res.status(200).json(new ApiResponse("Test already submitted"));
      }

      // ── Write-behind (step 3.2, when AUTOSAVE_DB_INTERVAL_SEC is set) ──
      // Redis holds the answers; the DB is written at most once per
      // interval per test (and by the worker's sweep once the student
      // stops saving). Anything unusual goes to the DB right away.
      const intervalMs = autosaveDbIntervalMs();
      if (typeof seq === "number" && intervalMs > 0) {
        let marked = false;
        try {
          await autosaveStore.markDirty(userId, testId, now);
          marked = true;
        } catch (err: any) {
          console.error("Autosave markDirty failed, writing now:", err?.message ?? err);
        }
        const dueNow = !flushedAt || now - flushedAt >= intervalMs || (state && state !== "IN_PROGRESS");
        if (marked && !dueNow) {
          return res.status(200).json(new ApiResponse("Saved"));
        }
      }

      // ── 2. Ask the worker to write it to the DB (confirmed publish) ──
      await updatingTestDetailsProducer.updateData({ ...details, seq });

      return res.status(200).json(new ApiResponse("Pushed in queue"));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in updating the details", err));
    }
  };

  // ── Last test session of the user with the paper ─────────────────
  public LastTestDetails = async (req: any, res: any) => {
    const { paperId } = req.query;
    const userId = req.user;

    try {
      const testStatusDetails = await testStatus.gettingAllTestDetails(
        userId,
        paperId,
      );

      let payload;
      if (testStatusDetails.length === 0) {
        payload = {};
      } else {
        // Submit writes COMPLETED to the DB before it returns (step 1.5),
        // so the DB status is final; no Redis check needed.
        const latestStatus = displayStatus(testStatusDetails[0]);

        payload = {
          status: latestStatus,
          created_at: testStatusDetails[0].created_at,
          testId: testStatusDetails[0].id,
        };
      }

      return res.status(200).json(new ApiResponse("Last Test Data", encryptPayload(payload)));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in getting Details", err));
    }
  };

  // ── Submitting the test → evaluate + write analytics cache ───────
  public submitTest = async (req: any, res: any) => {
    const { testId, timeLeft, questionsById }: detailsFromFrontend = req.body;
    const userId = req.user;

    try {
      if (!testId) {
        return res.status(400).json(new ApiError("testId is required"));
      }

      // Ownership + the real paperId (the body's paperId is not trusted).
      const test = await testStatus.getOwnedTest(testId, userId);
      if (!test) {
        return res.status(404).json(new ApiError("Test session not found"));
      }

      if (test.status === "COMPLETED") {
        // Double click / retried request: nothing to write again.
        const report = await submittedReportCache.get(userId, testId);
        return res
          .status(200)
          .json(new ApiResponse("Test already submitted", report ? encryptPayload(report) : undefined));
      }

      const questionStatusArray = Object.values(questionsById || {}).map(
        (q: any) => {
          let formattedAnswer: string[] = [];

          if (
            q.numericAnswer !== null &&
            q.numericAnswer !== undefined &&
            q.numericAnswer !== ""
          ) {
            formattedAnswer.push(String(q.numericAnswer));
          } else if (
            Array.isArray(q.selectedOptionIds) &&
            q.selectedOptionIds.length > 0
          ) {
            formattedAnswer = q.selectedOptionIds.map(String);
          } else if (q.userAnswer !== null && q.userAnswer !== undefined) {
            formattedAnswer = Array.isArray(q.userAnswer)
              ? q.userAnswer.map(String)
              : [String(q.userAnswer)];
          }

          return {
            isVisited: !!q.isVisited,
            markedForReview: !!q.markedForReview,
            questionId: q.questionId,
            userAnswer: formattedAnswer,
            // The frontend sends `timeSpent` (see step 1.4).
            timeSpent: Number(q.timeSpent ?? q.timeSpentSeconds ?? 0) || 0,
            status:
              formattedAnswer.length > 0
                ? AttemptStatus.answered
                : AttemptStatus.notAnswered,
          };
        },
      );

      // The time left the report uses must be the one completeTest stores
      // (the worker rebuilds the report from it; step 7.4).
      const validTimeLeft =
        typeof timeLeft === "number" && Number.isFinite(timeLeft) && timeLeft >= 0 ? Math.floor(timeLeft) : null;

      const details: updatingDetails = {
        ...req.body,
        timeLeft: validTimeLeft ?? test.timeLeft,
        testId,
        userId,
        paperId: test.paperId,
        state: "COMPLETED",
        questionStatus: questionStatusArray,
      };

      const testEvaluate = await testEvaluation.evaluation(details, userId);

      if (!testEvaluate) {
        return res
          .status(400)
          .json(new ApiError("Evaluation failed. Cannot submit test."));
      }

      // ── 1. Durable: answers + COMPLETED in one DB transaction ──
      const outcome = await testStatus.completeTest(
        testId,
        userId,
        typeof timeLeft === "number" ? timeLeft : null,
        (testEvaluate as any).finalVerdict ?? [],
      );
      if (outcome === "alreadyCompleted") {
        // A concurrent submit won the race; its answers are saved.
        return res.status(200).json(new ApiResponse("Test already submitted", encryptPayload(testEvaluate)));
      }

      // ── 2. Best effort from here: the test is already saved ─────
      // Report for the report page until the worker has built analytics.
      await Promise.all([
        submittedReportCache
          .set(userId, testId, testEvaluate)
          .catch((err) => console.error("submittedReportCache.set failed:", err?.message ?? err)),
        // Close the autosave copy so late autosaves become no-ops.
        autosaveStore
          .markSubmitted(userId, testId)
          .catch((err) => console.error("autosaveStore.markSubmitted failed:", err?.message ?? err)),
        // Submit wrote everything: nothing left for the write-behind sweep.
        autosaveStore
          .clearDirty(userId, testId, Number.MAX_SAFE_INTEGER)
          .catch((err) => console.error("autosaveStore.clearDirty failed:", err?.message ?? err)),
        // Unique-solved counts changed (step 4.2); never throws.
        reportCache.invalidate(userId),
      ]);

      // ── 3. Analytics in the worker. If this publish fails, the
      // watchdog re-queues COMPLETED tests that are still unanalyzed.
      try {
        await testEvaluationProducer.evaluateTheData({ testId, studentId: userId });
      } catch (err: any) {
        metrics.inc("submit.publishFailed");
        console.error("Analytics publish failed after submit (watchdog will retry):", err?.message ?? err);
      }

      return res
        .status(200)
        .json(new ApiResponse("Test submitted successfully", encryptPayload(testEvaluate)));
    } catch (err: any) {
      console.error("submitTest failed:", err);
      return res
        .status(500)
        .json(new ApiError("Error in submitting the test", err));
    }
  };

  // getting the details of the last test session
  // ── Getting all papers for a year+exam with attempt status ──────────
  public getPapersWithStatus = async (req: any, res: any) => {
    const { examName, year } = req.query;
    const userId = req.user;

    try {
      if (!examName || !year) {
        return res
          .status(400)
          .json(new ApiError("examName and year are required"));
      }

      const parsedYear = parseInt(year as string, 10);
      if (isNaN(parsedYear)) {
        return res
          .status(400)
          .json(new ApiError("year must be a valid number"));
      }

      // ── Step 1: Get all papers for this exam + year ──────────────
      // Step 4.4: same cache as GET /paper/get (was a DB query every time).
      const papers = (await paperListCache.get(
        parsedYear,
        examName as ExamName,
      )) as any[];

      if (!papers || papers.length === 0) {
        return res
          .status(200)
          .json(new ApiResponse("No papers found for this exam and year", []));
      }

      const paperIds = papers.map((p: any) => p.id);

      // ── Step 2: Get all testStatus rows for this student + these papers ──
      // One query for all papers at once — no N+1
      const allTestSessions = await testStatus.gettingAllTestDetailsForPapers(
        userId,
        paperIds,
      );

      // ── Step 3: Group sessions by paperId ────────────────────────
      // A student may have multiple attempts on the same paper
      const sessionsByPaper: Record<string, any[]> = {};
      for (const s of allTestSessions) {
        // PAUSED is derived, not stored any more (step 3.1).
        const { updated_at, ...session } = { ...s, status: displayStatus(s) };
        if (!sessionsByPaper[session.paperId]) {
          sessionsByPaper[session.paperId] = [];
        }
        sessionsByPaper[session.paperId].push(session);
      }

      // ── Step 4: Build response — one entry per paper ─────────────
      const result = papers.map((p: any) => {
        const sessions = sessionsByPaper[p.id] ?? [];

        // Sort sessions newest first
        sessions.sort(
          (a: any, b: any) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        );

        const latestSession = sessions[0] ?? null;

        // Derive overall attempt status for this paper
        let attemptStatus: "not_attempted" | "in_progress" | "completed" =
          "not_attempted";
        if (latestSession) {
          if (latestSession.status === "COMPLETED") {
            attemptStatus = "completed";
          } else if (
            latestSession.status === "IN_PROGRESS" ||
            latestSession.status === "PAUSED"
          ) {
            attemptStatus = "in_progress";
          }
        }

        return {
          // ── Paper details ────────────────────────────────────
          paperId: p.id,
          examName: examName,
          year: p.year,
          month: p.month,
          day: p.day,
          date: p.date,
          shift: p.shift,
          mode: p.mode,
          totalMarks: p.totalMarks,
          totalDuration: p.totalDuration,
          totalQuestions: p.totalQuestions,

          // ── Attempt status ───────────────────────────────────
          attemptStatus,
          totalAttempts: sessions.length,

          // Latest attempt info (null if never attempted)
          latestAttempt: latestSession
            ? {
                testId: latestSession.id,
                status: latestSession.status,
                isAnalyzed: latestSession.isAnalyzed,
                createdAt: latestSession.created_at,
                timeLeft: latestSession.timeLeft,
              }
            : null,

          // All attempts (newest first)
          allAttempts: sessions.map((s: any) => ({
            testId: s.id,
            status: s.status,
            isAnalyzed: s.isAnalyzed,
            createdAt: s.created_at,
            timeLeft: s.timeLeft,
          })),
        };
      });

      return res
        .status(200)
        .json(new ApiResponse("Papers with attempt status", encryptPayload(result)));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in getting papers with status", err));
    }
  };
}

export const testController = new TestController();
