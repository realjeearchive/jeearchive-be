// "Your attempts at this question" (practice History tab). Found in the
// local browser test: right after a submit the same attempt was listed twice
// (Redis copy + DB row), and mock-test attempts showed "Invalid Date".
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { waitForRedis } from "../../src/lib/redisBootstrap";
import { closeSharedClients } from "../../src/lib/shutdown";
import { chapterWiseCacheService } from "../../src/services/chapterWiseCacheService";
import { analytics } from "../../src/repositories/analytics.db";
import { chapterWisePractice } from "../../src/repositories/chapterWisePractice.db";
import { testStatus } from "../../src/repositories/testStatus.db";
import { seedPaper, seedStudent, SeedQuestion, tag } from "../helpers/seed";

const db: any = database;
let studentId: string, paperId: string, qs: SeedQuestion[];

beforeAll(async () => {
  await waitForRedis({ maxAttempts: 20 });
  const t = tag();
  ({ paperId, questions: qs } = await seedPaper(db, t, 1));
  ({ studentId } = await seedStudent(db, t));
});
afterAll(async () => {
  for (const [, step] of closeSharedClients()) await Promise.resolve(step(Date.now() + 5000)).catch(() => {});
});

const attemptFor = (q: SeedQuestion) => ({
  studentId, questionId: q.id, timeSpent: 4, userAnswer: ["C"], status: "answered",
  isCorrect: false, marksObtained: -1, marks: -1, positiveMarks: 4, negativeMarks: 1, verdict: "wrong", type: q.type,
});

describe("practice attempt history", () => {
  it("lists an attempt once while it is both in Redis and in the DB", async () => {
    const q = qs[0];
    const pending = await chapterWiseCacheService.addPending(studentId, q.id, attemptFor(q));
    // The worker has written it but not yet trimmed Redis.
    await analytics.persistPracticeAttempts(studentId, [pending]);

    const { chapterAttempts } = await chapterWisePractice.getQuestionAttemptsHistory(q.id, studentId);
    expect(chapterAttempts).toHaveLength(1);
    expect(chapterAttempts[0]).toMatchObject({ id: pending.attemptId, isPending: false });
  });

  it("still shows an attempt that is only in Redis", async () => {
    const q = qs[1];
    await chapterWiseCacheService.addPending(studentId, q.id, attemptFor(q));
    const { chapterAttempts } = await chapterWisePractice.getQuestionAttemptsHistory(q.id, studentId);
    expect(chapterAttempts).toHaveLength(1);
    expect(chapterAttempts[0].isPending).toBe(true);
  });

  it("gives mock-test attempts a created_at", async () => {
    const q = qs[2];
    const testId = (await testStatus.startNewTestSession(studentId, paperId)).testId as string;
    await db.testQuestionAttemptStatus.create({
      data: { questionId: q.id, testStatusId: testId, studentId, isCorrect: true, status: "answered", marksObtained: 4, timeSpent: 9, userAnswer: q.correct },
    });
    const { testAttempts } = await chapterWisePractice.getQuestionAttemptsHistory(q.id, studentId);
    expect(testAttempts).toHaveLength(1);
    const created = (testAttempts[0] as any).created_at;
    expect(created).toBeInstanceOf(Date);
    expect(Number.isNaN(new Date(created).getTime())).toBe(false);
  });
});
