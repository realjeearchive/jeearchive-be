import {
  AttemptStatus,
  Prisma,
  PrismaClient,
  questionType,
  TestState,
} from "@prisma/client";
import { randomUUID } from "crypto";
import { database } from "../lib/database";
import { updatingDetails } from "../types/testStatus.types";
import { encryptPayload } from "../utils/encryption";
import { question } from "./question.db";
import type { AutosaveSnapshot } from "../services/autosaveStore";

/**
 * "Paused" is worked out when reading instead of written by the watchdog
 * (step 3.1): an IN_PROGRESS test with no save for this long is shown as
 * PAUSED. Longer than the DB save interval of autosaves (step 3.2: 10 min),
 * so a test someone is working on never shows as paused.
 */
export const SHOW_AS_PAUSED_AFTER_MS = 15 * 60_000;

export function displayStatus(
  row: { status: TestState | string; updated_at?: Date | string | null },
  now: number = Date.now(),
): TestState | string {
  if (row.status !== TestState.IN_PROGRESS || !row.updated_at) return row.status;
  return now - new Date(row.updated_at).getTime() > SHOW_AS_PAUSED_AFTER_MS ? TestState.PAUSED : row.status;
}

class TestStatus {
  private db: PrismaClient;

  constructor(database: PrismaClient) {
    this.db = database;
  }

  // =================================================================
  // API 1: SESSION MANAGEMENT
  // =================================================================
  async startNewTestSession(
    userId: string,
    paperId: string,
    totalTime: number = 10800,
  ) {
    try {
      const existingTests = await this.gettingAllTestDetails(userId, paperId);
      const latestTest = existingTests[0];

      // "Start" on a paper with an unfinished attempt is a restart: the
      // unfinished attempt and its answers are deleted (kept on purpose,
      // step 7.6). Completed attempts are never deleted.
      if (
        latestTest &&
        (latestTest.status === "IN_PROGRESS" || latestTest.status == "PAUSED")
      ) {
        await this.db.testStatus.delete({
          where: { id: latestTest.id },
        });
      }

      const newTest = await this.startingNewTest(
        userId,
        paperId,
        new Date(),
        totalTime,
      );

      return {
        testId: newTest.id,
        status: newTest.status,
        message: "New Test Started Successfully",
      };
    } catch (err) {
      console.error("Error in startNewTestSession:", err);
      throw err;
    }
  }

  // =================================================================
  // API 2: DATA FETCHING (Updated for Subject -> Section Structure)
  // =================================================================
  /**
   * @param autosaved  the Redis autosave copy (step 1.4). Its answers and
   *   position override the DB's, which may lag behind the worker. Ignored
   *   once the test is COMPLETED.
   */
  async getSessionData(
    testStatusId: string,
    userId: string,
    autosaved: AutosaveSnapshot | null = null,
  ) {
    try {
      // 1. Fetch Test Session
      const currentTestStatus = await this.db.testStatus.findUnique({
        where: { id: testStatusId },
      });

      if (!currentTestStatus) {
        throw new Error("Test Session not found");
      }

      if (currentTestStatus.studentId !== userId) {
        throw new Error("Unauthorized access to this test session");
      }

      // 2. Fetch User Attempts
      const userAttempts = await this.db.testQuestionAttemptStatus.findMany({
        where: { testStatusId: testStatusId },
      });

      // 3. Fetch Raw Questions
      // Answers and solutions only once the test is submitted (step 2.3).
      const rawPaperData: any = await question.getRawQuestionsForPaper(
        currentTestStatus.paperId,
        userId,
        { includeAnswers: currentTestStatus.status === TestState.COMPLETED },
      );

      if (!rawPaperData) throw new Error("Paper data not found");

      // 4. Create Map for O(1) Access
      const attemptMap = new Map();
      userAttempts.forEach((att) => attemptMap.set(att.questionId, att));

      const overlay =
        autosaved && !autosaved.submitted && currentTestStatus.status !== TestState.COMPLETED
          ? autosaved
          : null;
      if (overlay) {
        for (const [questionId, q] of overlay.questions) {
          attemptMap.set(questionId, {
            userAnswer: q.userAnswer,
            isVisited: q.isVisited,
            markedForReview: q.markedForReview,
            timeSpent: q.timeSpent,
            status: q.status,
          });
        }
      }

      // 5. Helper: Recursively traverse object to find arrays of questions
      const mergeAttemptsRecursive = (data: any): any => {
        if (Array.isArray(data)) {
          return data.map((q: any) => {
            const userAttempt = attemptMap.get(q.id);
            return {
              ...q,
              attemptStatus: userAttempt
                ? {
                    userAnswer: userAttempt.userAnswer,
                    isVisited: userAttempt.isVisited,
                    markedForReview: userAttempt.markedForReview,
                    timeSpent: userAttempt.timeSpent,
                    status: userAttempt.status,
                  }
                : {
                    userAnswer: null,
                    isVisited: false,
                    markedForReview: false,
                    timeSpent: 0,
                    status: AttemptStatus.notAnswered,
                  },
            };
          });
        }

        if (data && typeof data === "object") {
          const newData: any = {};
          for (const key in data) {
            if (key === "paperDetails") {
              newData[key] = data[key];
            } else {
              newData[key] = mergeAttemptsRecursive(data[key]);
            }
          }
          return newData;
        }

        return data;
      };

      // 6. Process Subjects
      const processedPhysics    = mergeAttemptsRecursive(rawPaperData.Physics);
      const processedChemistry  = mergeAttemptsRecursive(rawPaperData.Chemistry);
      const processedMathematics = mergeAttemptsRecursive(rawPaperData.Mathematics);

      // 7. Construct Final Payload
      const finalPayload = {
        session: {
          testId:           currentTestStatus.id,
          timeLeft:         overlay ? overlay.meta.timeLeft : currentTestStatus.timeLeft,
          activeSection:    (overlay && overlay.meta.activeSection) || currentTestStatus.activeSection,
          activeQuestionId: (overlay && overlay.meta.activeQuestionId) || currentTestStatus.activeQuestionId,
          status:           currentTestStatus.status,
          startTime:        currentTestStatus.created_at,
        },
        paper:       rawPaperData.paperDetails,
        Physics:     processedPhysics,
        Chemistry:   processedChemistry,
        Mathematics: processedMathematics,
      };

      return finalPayload;
    } catch (err) {
      console.error("Error in getSessionData:", err);
      throw err;
    }
  }

  // =================================================================
  // HELPER METHODS
  // =================================================================

  private async startingNewTest(
    userId: string,
    paperId: string,
    created_at: Date,
    time: number,
  ) {
    return await this.db.testStatus.create({
      data: {
        studentId:  userId,
        paperId,
        status:     TestState.IN_PROGRESS,
        created_at,
        updated_at: created_at,
        timeLeft:   time,
      },
    });
  }

  private async resumeTest(testStatusId: string) {
    await this.db.testStatus.update({
      where: { id: testStatusId },
      data:  { status: TestState.IN_PROGRESS },
    });
  }

  async gettingAllTestDetails(userId: string, paperId: string) {
    return await this.db.testStatus.findMany({
      where: {
        paperId:   paperId,
        studentId: userId,
      },
      orderBy: { created_at: "desc" },
    });
  }

  // =================================================================
  // 3. UPDATING TEST DETAILS
  // =================================================================
  /**
   * @param options.staleBefore  set when this autosave is a *retry*: its
   *   original publish time (ms). Question rows written after that time hold
   *   newer answers and are left alone, so a delayed retry can't overwrite them.
   */
  async updatingTestDetails(
    updateDetails: updatingDetails,
    options: { staleBefore?: number } = {},
  ) {
    try {
      const testId = updateDetails.testId;
      const staleBefore =
        options.staleBefore !== undefined ? new Date(options.staleBefore) : undefined;
      const now = new Date();

      // Messages queued by older versions may lack userId: look it up once.
      let studentId: string | undefined = updateDetails.userId || undefined;
      if (!studentId) {
        const row = await this.db.testStatus.findUnique({ where: { id: testId }, select: { studentId: true } });
        if (!row) {
          console.warn(`Skipped: TestID ${testId} not found.`);
          return null;
        }
        studentId = row.studentId;
      }
      const owner = studentId;

      // Two statements (step 3.3; was a pre-read, a find, a createMany and
      // one UPDATE per question): the guarded parent update, then one
      // multi-row upsert. Kept in one transaction so the parent row lock
      // makes a concurrent submit wait, and an autosave can never overwrite
      // the answers of a COMPLETED test.
      return await this.db.$transaction(
        async (tx) => {
          const data: any = {
            timeLeft:         updateDetails.timeLeft,
            activeSection:    updateDetails.activeSection,
            activeQuestionId: updateDetails.activeQuestionId,
            updated_at:       now,
          };
          // An autosave never completes a test; only submit does.
          if (updateDetails.state && updateDetails.state !== TestState.COMPLETED) {
            data.status = updateDetails.state;
          }
          const { count } = await tx.testStatus.updateMany({
            where: {
              id: testId,
              studentId: owner, // never write into another student's test
              status: { not: TestState.COMPLETED },
              // A retried (stale) autosave only updates the parent if
              // nothing newer has been saved since it was sent.
              ...(staleBefore ? { updated_at: { lt: staleBefore } } : {}),
            },
            data,
          });

          if (count === 0) {
            const current = await tx.testStatus.findUnique({
              where: { id: testId },
              select: { status: true, studentId: true },
            });
            if (!current) {
              console.warn(`Skipped: TestID ${testId} not found.`);
              return null;
            }
            if (current.studentId !== owner) {
              console.warn(`Skipped autosave: test ${testId} does not belong to ${owner}.`);
              return null;
            }
            if (current.status === TestState.COMPLETED) {
              // Autosaves and submit travel separately; a late autosave must
              // not reopen or overwrite a submitted test.
              console.warn(`Skipped stale autosave: TestID ${testId} is already COMPLETED.`);
              return null;
            }
            // Stale retry: the parent had newer data, but some of this
            // message's questions may still be missing. Continue.
            if (!staleBefore) return null;
          }

          const questions = updateDetails.questionStatus ?? [];
          if (questions.length > 0) {
            await tx.$executeRaw(buildAttemptUpsert(testId, owner, questions, now, staleBefore));
          }
          return true;
        },
        { maxWait: 5000, timeout: 20000 },
      );
    } catch (err) {
      console.error("updatingTestDetails failed:", err);
      throw err;
    }
  }

  async gettingTestDetails(testStatusId: string) {
    try {
      const testContext = await this.db.testStatus.findUnique({
        where: { id: testStatusId },
        include: {
          testQuestionStatus: {
            include: {
              questions: true,
            },
          },
          papers: true,
        },
      });

      return testContext;
    } catch (err: any) {
      throw err;
    }
  }

  // =================================================================
  // 4. FINAL SUBMIT TEST
  // =================================================================
  /** The test if it belongs to this student, else null. One indexed read. */
  async getOwnedTest(testId: string, studentId: string) {
    const test = await this.db.testStatus.findUnique({
      where: { id: testId },
      select: { id: true, studentId: true, paperId: true, status: true, timeLeft: true },
    });
    return test && test.studentId === studentId ? test : null;
  }

  /**
   * COMPLETED tests whose analytics were never built (e.g. the publish after
   * submit failed). Bounded window so it only scans recent rows of the
   * (status, updated_at) index.
   */
  async findUnanalyzedCompleted(olderThanMs: number, windowMs: number, limit: number) {
    const now = Date.now();
    return this.db.testStatus.findMany({
      where: {
        status: TestState.COMPLETED,
        isAnalyzed: false,
        updated_at: { lt: new Date(now - olderThanMs), gt: new Date(now - windowMs) },
      },
      select: { id: true, studentId: true },
      take: limit,
    });
  }

  /**
   * Step 1.5: the submit request itself makes the test durable. In one
   * transaction: mark COMPLETED (only if it isn't already) and upsert every
   * question's final verdict in ONE multi-row statement. Analytics are built
   * later by the worker.
   */
  async completeTest(
    testId: string,
    studentId: string,
    timeLeft: number | null,
    finalVerdict: any[],
  ): Promise<"completed" | "alreadyCompleted"> {
    return this.db.$transaction(
      async (tx) => {
        const data: any = { status: TestState.COMPLETED, updated_at: new Date() };
        if (typeof timeLeft === "number" && Number.isFinite(timeLeft) && timeLeft >= 0) {
          data.timeLeft = Math.floor(timeLeft);
        }
        const updated = await tx.testStatus.updateMany({
          where: { id: testId, studentId, status: { not: TestState.COMPLETED } },
          data,
        });
        if (updated.count === 0) return "alreadyCompleted" as const;

        if (finalVerdict.length > 0) {
          const now = toSqlDateTime(new Date());
          const rows = finalVerdict.map((q) => {
            const userAnswer = Array.isArray(q.userAnswer) ? q.userAnswer.map(String) : [];
            const status = q.isVisited
              ? userAnswer.length > 0 ? AttemptStatus.answered : AttemptStatus.visited
              : AttemptStatus.notAnswered;
            return Prisma.sql`(${randomUUID()}, ${q.questionId}, ${testId}, ${studentId},
              ${q.verdict === "correct" ? 1 : 0}, ${status}, ${Number(q.marks) || 0},
              ${Math.max(0, Math.floor(Number(q.timeSpent) || 0))}, ${JSON.stringify(userAnswer)},
              ${q.isVisited ? 1 : 0}, ${q.markedForReview ? 1 : 0}, 1, ${now})`;
          });
          // VALUES(col) works on TiDB, MySQL 8 and MariaDB.
          await tx.$executeRaw`
            INSERT INTO testQuestionAttemptStatus
              (id, questionId, testStatusId, studentId, isCorrect, status, marksObtained,
               timeSpent, userAnswer, isVisited, markedForReview, isAnalyzed, updated_at)
            VALUES ${Prisma.join(rows)}
            ON DUPLICATE KEY UPDATE
              isCorrect = VALUES(isCorrect), status = VALUES(status),
              marksObtained = VALUES(marksObtained), timeSpent = VALUES(timeSpent),
              userAnswer = VALUES(userAnswer), isVisited = VALUES(isVisited),
              markedForReview = VALUES(markedForReview), isAnalyzed = VALUES(isAnalyzed),
              updated_at = VALUES(updated_at)`;
        }
        return "completed" as const;
      },
      { maxWait: 10000, timeout: 20000 },
    );
  }

  /** Before step 1.5 the worker did this. Kept for messages queued before the deploy. */
  async finalSubmitTest(
    testId: string,
    studentId: string,
    created_at: Date,
    evaluationReport: any,
  ) {
    try {
      const existingTest = await this.db.testStatus.findUnique({
        where: { id: testId },
      });

      if (!existingTest) throw new Error(`TestID ${testId} not found`);

      const finalVerdict: any[] = evaluationReport.finalVerdict ?? [];

      await this.db.$transaction(
        async (tx) => {
          // ── 1. Mark testStatus as COMPLETED ─────────────────────
          await tx.testStatus.update({
            where: { id: testId },
            data: {
              status:     "COMPLETED",
              updated_at: new Date(),
            },
          });

          // ── 2. Upsert every question with full evaluation data ───
          if (finalVerdict.length > 0) {
            const questionIds = finalVerdict.map(q => q.questionId);

            // 1. Bulk fetch existing attempts
            const existingAttempts = await tx.testQuestionAttemptStatus.findMany({
              where: {
                testStatusId: testId,
                questionId: { in: questionIds }
              },
              select: { questionId: true }
            });

            const existingSet = new Set(existingAttempts.map(a => a.questionId));

            const toCreate = [];
            const toUpdate = [];

            for (const q of finalVerdict) {
              const isCorrect = q.verdict === "correct";
              const dataObj: any = {
                timeSpent:       q.timeSpent || 0,
                userAnswer:      q.userAnswer || [],
                status:          q.isVisited
                  ? q.userAnswer?.length > 0 ? "answered" : "visited"
                  : "notAnswered",
                isVisited:       q.isVisited || false,
                markedForReview: q.markedForReview || false,
                isCorrect:       isCorrect,
                marksObtained:   q.marks || 0,
                isAnalyzed:      true,
              };

              if (existingSet.has(q.questionId)) {
                toUpdate.push({
                  questionId: q.questionId,
                  data: { ...dataObj, updated_at: new Date() }
                });
              } else {
                toCreate.push({
                  testStatusId:    testId,
                  questionId:      q.questionId,
                  studentId,
                  ...dataObj
                });
              }
            }

            // 2. Bulk create new records
            if (toCreate.length > 0) {
              await tx.testQuestionAttemptStatus.createMany({
                data: toCreate
              });
            }

            // 3. Update existing records
            if (toUpdate.length > 0) {
              await Promise.all(
                toUpdate.map(u => 
                  tx.testQuestionAttemptStatus.update({
                    where: {
                      questionId_testStatusId: {
                        questionId: u.questionId,
                        testStatusId: testId
                      }
                    },
                    data: u.data
                  })
                )
              );
            }
          }
        },
        { maxWait: 20000, timeout: 60000 },
      );

      console.log(`finalSubmitTest complete - ${finalVerdict.length} questions saved for test ${testId}`);
      return true;
    } catch (err) {
      console.error("finalSubmitTest failed:", err);
      throw err;
    }
  }

  // =================================================================
  // 6. GET ALL TEST DETAILS FOR MULTIPLE PAPERS (newest attempt first)
  // =================================================================
  async gettingAllTestDetailsForPapers(studentId: string, paperIds: string[]) {
    try {
      return await this.db.testStatus.findMany({
        where: {
          studentId,
          paperId: { in: paperIds },
        },
        select: {
          id:         true,
          paperId:    true,
          status:     true,
          timeLeft:   true,
          isAnalyzed: true,
          created_at: true,
          updated_at: true,
        },
        orderBy: { created_at: "desc" },   // newest attempt first
      });
    } catch (err: any) {
      throw err;
    }
  }
}

// "YYYY-MM-DD HH:MM:SS.mmm" in UTC, how Prisma stores DateTime columns.
function toSqlDateTime(d: Date): string {
  return d.toISOString().replace("T", " ").replace("Z", "");
}

export const testStatus = new TestStatus(database);

const ATTEMPT_STATUSES = new Set<string>(Object.values(AttemptStatus));

/** Answer as stored: numeric answer, selected options, or the raw answer. */
function formatAnswer(q: any): string[] {
  if (q.numericAnswer !== null && q.numericAnswer !== undefined && q.numericAnswer !== "") {
    return [String(q.numericAnswer)];
  }
  if (Array.isArray(q.selectedOptionIds) && q.selectedOptionIds.length > 0) {
    return q.selectedOptionIds.map(String);
  }
  if (q.userAnswer !== null && q.userAnswer !== undefined) {
    return Array.isArray(q.userAnswer) ? q.userAnswer.map(String) : [String(q.userAnswer)];
  }
  return [];
}

/**
 * One INSERT … ON DUPLICATE KEY UPDATE for all of an autosave's questions
 * (unique key (questionId, testStatusId)). With staleBefore (a retried
 * message), rows saved after that time keep their newer values: each column
 * is only replaced when the row is older. updated_at is assigned last, since
 * MySQL/TiDB evaluate the assignments left to right.
 */
export function buildAttemptUpsert(
  testId: string,
  studentId: string,
  questions: any[],
  now: Date,
  staleBefore?: Date,
): Prisma.Sql {
  // The last entry wins if a question appears twice in one message.
  const byId = new Map<string, any>();
  for (const q of questions) if (q?.questionId) byId.set(String(q.questionId), q);
  const ts = toSqlDateTime(now);

  const rows = [...byId.values()].map((q) => {
    const status = ATTEMPT_STATUSES.has(q.status) ? q.status : AttemptStatus.notAnswered;
    return Prisma.sql`(${randomUUID()}, ${String(q.questionId)}, ${testId}, ${studentId},
      ${Math.max(0, Math.floor(Number(q.timeSpent) || 0))}, ${JSON.stringify(formatAnswer(q))},
      ${status}, ${q.isVisited ? 1 : 0}, ${q.markedForReview ? 1 : 0}, ${ts})`;
  });

  const cols = ["timeSpent", "userAnswer", "status", "isVisited", "markedForReview", "updated_at"];
  const assignments = staleBefore
    ? Prisma.join(
        cols.map((c) =>
          Prisma.sql`${Prisma.raw(c)} = IF(updated_at < ${toSqlDateTime(staleBefore)}, VALUES(${Prisma.raw(c)}), ${Prisma.raw(c)})`),
        ", ",
      )
    : Prisma.raw(cols.map((c) => `${c} = VALUES(${c})`).join(", "));

  return Prisma.sql`
    INSERT INTO testQuestionAttemptStatus
      (id, questionId, testStatusId, studentId, timeSpent, userAnswer, status, isVisited, markedForReview, updated_at)
    VALUES ${Prisma.join(rows)}
    ON DUPLICATE KEY UPDATE ${assignments}`;
}
