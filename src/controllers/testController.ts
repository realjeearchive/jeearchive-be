import { updatingTestDetailsProducer } from "../rabbitmq/producers/updateTestDetails-producer";
import { testStatus } from "../repositories/testStatus.db";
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
import { cacheService } from "../lib/caching";
import {
  cachingDataTestUpperLayer,
  insideTestId,
} from "../types/caching.types";
import { autosaveStore } from "../services/autosaveStore";
import { paper } from "../repositories/paper.db";
import { encryptPayload } from "../utils/encryption";
class TestController {
  constructor() {}

  // ── Creating new test ────────────────────────────────────────────
  public createTestStatus = async (req: any, res: any) => {
    const { paperId } = req.body;
    const userId = req.user;

    try {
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

      console.log(err) ; 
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
      let seq: number | null | undefined;
      try {
        seq = await autosaveStore.save(
          userId,
          testId,
          { paperId, timeLeft, activeSection, activeQuestionId, state },
          questionStatusArray,
        );
      } catch (err: any) {
        // Redis down: the queue message alone still carries this delta.
        console.error("Autosave Redis save failed, queue only:", err?.message ?? err);
      }
      if (seq === null) {
        // Already submitted: a late autosave must not change anything.
        return res.status(200).json(new ApiResponse("Test already submitted"));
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
        let latestStatus = testStatusDetails[0].status;

        // ── Verify against Redis in case it's still processing as COMPLETED ──
        if (latestStatus === "IN_PROGRESS" || latestStatus === "PAUSED") {
          try {
            const upperLayer = await cacheService.getCache(
              `${userId}:testUpperLayer`,
            );
            if (upperLayer && Array.isArray(upperLayer.testId)) {
              const isCompleted = upperLayer.testId.some(
                (t: any) => t.id === testStatusDetails[0].id,
              );
              if (isCompleted) {
                latestStatus = "COMPLETED";
              }
            }
          } catch (err) {
            console.error(
              "Error fetching redis upper layer in LastTestDetails:",
              err,
            );
          }
        }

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
    const created_at_string = String(created_at ?? "");

    try {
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
            isVisited: q.isVisited,
            markedForReview: q.markedForReview,
            questionId: q.questionId,
            userAnswer: formattedAnswer,
            timeSpent: q.timeSpentSeconds || 0,
            status:
              q.status === AttemptStatus.answered
                ? AttemptStatus.answered
                : AttemptStatus.notAnswered,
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

      const testEvaluate = await testEvaluation.evaluation(details, userId);

      if (!testEvaluate) {
        return res
          .status(400)
          .json(new ApiError("Evaluation failed. Cannot submit test."));
      }

      let gettingUserUpperLayer: cachingDataTestUpperLayer =
        await cacheService.getCache(`${userId}:testUpperLayer`);

      if (
        !gettingUserUpperLayer ||
        !Array.isArray(gettingUserUpperLayer.testId)
      ) {
        gettingUserUpperLayer = { testId: [] };
      }

      const dataToInsert: insideTestId = {
        id: testId,
        created_at: created_at_string,
      };
      gettingUserUpperLayer.testId.push(dataToInsert);

      // ── Persist analytics + clean up in-progress cache ────────
      await Promise.all([
        cacheService.setCache(
          `${userId}:testUpperLayer`,
          gettingUserUpperLayer,
        ),
        cacheService.setCache(
          `${userId}:${testId}:${created_at_string}`,
          testEvaluate,
        ),
        // Close the autosave copy: drops the answers (this submit has all of
        // them) and makes later autosaves no-ops. Never fails the submit.
        autosaveStore
          .markSubmitted(userId, testId)
          .catch((err) => console.error("autosaveStore.markSubmitted failed:", err?.message ?? err)),
      ]);

      console.log("CONTROLLER created_at_string:", created_at_string);

      await testEvaluationProducer.evaluateTheData({
        testId,
        studentId: userId,
        created_at: created_at_string,
        report: testEvaluate,
      });

      return res
        .status(200)
        .json(new ApiResponse("Test submitted successfully", encryptPayload(testEvaluate)));
    } catch (err: any) {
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
      const papers = (await paper.gettingPaperInformation(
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

      // ── Check Redis Analytics UpperLayer for recent test submissions ──
      let upperLayer: any = null;
      try {
        upperLayer = await cacheService.getCache(`${userId}:testUpperLayer`);
      } catch (err) {
        console.error("Error fetching redis upper layer:", err);
      }

      const completedTestIds = new Set(
        upperLayer && Array.isArray(upperLayer.testId)
          ? upperLayer.testId.map((t: any) => t.id)
          : [],
      );

      // ── Step 3: Group sessions by paperId ────────────────────────
      // A student may have multiple attempts on the same paper
      const sessionsByPaper: Record<string, any[]> = {};
      for (const session of allTestSessions) {
        // Override status if completed in Redis
        let currentStatus = session.status;
        if (
          (currentStatus === "IN_PROGRESS" || currentStatus === "PAUSED") &&
          completedTestIds.has(session.id)
        ) {
          currentStatus = "COMPLETED";
        }
        session.status = currentStatus;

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
