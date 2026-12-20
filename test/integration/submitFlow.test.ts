// End to end with the real API and worker processes (step 8.1):
// start → autosave → reload → submit → worker builds analytics → report page,
// plus a worker killed after writing analytics but before acking the message.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "path";
import { database } from "../../src/lib/database";
import { evaluatePaper } from "../../src/services/evaluate";
import { accessToken, client, Proc, start, stop, waitFor } from "../helpers/api";
import { seedPaper, seedStudent, SeedQuestion, tag } from "../helpers/seed";

const db: any = database;
const API_PORT = 41_000 + Math.floor(Math.random() * 1000);
const WORKER_PORT = API_PORT + 1;
const BASE = `http://127.0.0.1:${API_PORT}`;
let api: Proc | undefined, worker: Proc | undefined;
let paperId: string, questions: SeedQuestion[];

const healthy = (url: string) => async () => (await fetch(url).catch(() => null))?.status === 200;
const startWorker = async (env: Record<string, string> = {}, preload: string[] = []) => {
  const w = start("worker/index.ts", { WORKERS: "eval,autosave", WORKER_PORT: String(WORKER_PORT), ...env }, preload);
  await waitFor("worker health", healthy(`http://127.0.0.1:${WORKER_PORT}/health`), 90_000);
  await waitFor("worker consuming", () => /Worker is now listening/.test(w.output()), 30_000);
  return w;
};

/** Answers: right for even questions, wrong for every third, blank otherwise. */
function answersFor(qs: SeedQuestion[], variant = 0) {
  const byId: Record<string, any> = {};
  qs.forEach((q, i) => {
    let a: string[] = [];
    if ((i + variant) % 2 === 0) a = q.correct;
    else if ((i + variant) % 3 === 0) a = q.type === "Integer" ? ["99"] : ["D"];
    byId[q.id] = { questionId: q.id, userAnswer: a, isVisited: true, markedForReview: i % 5 === 0, timeSpent: 30 + i };
  });
  return byId;
}

beforeAll(async () => {
  ({ paperId, questions } = await seedPaper(db, tag(), 6));
  api = start("server.ts", { PORT: String(API_PORT) });
  await waitFor("API ready", healthy(`${BASE}/ready`), 90_000);
  worker = await startWorker();
}, 240_000);

afterAll(async () => {
  await stop(worker);
  await stop(api);
  await database.$disconnect();
});

async function newStudent() {
  const s = await seedStudent(db, tag());
  return { ...s, api: client(BASE, accessToken(s.userId, s.studentId)) };
}

describe("a student's test, end to end", () => {
  it("autosave → reload → submit → stored report equals what the student saw", async () => {
    const s = await newStudent();
    const created = await s.api.post("/api/testStatus/create", { paperId });
    expect(created.status).toBe(200);
    const testId = created.data.testId;

    // Two autosaves; the second changes one answer.
    const first = answersFor(questions.slice(0, 6));
    expect((await s.api.post("/api/testStatus/update", { testId, paperId, timeLeft: 10_000, state: "IN_PROGRESS", questionsById: first })).status).toBe(200);
    const changed = { [questions[1].id]: { ...first[questions[1].id], userAnswer: questions[1].correct } };
    expect((await s.api.post("/api/testStatus/update", { testId, paperId, timeLeft: 9_800, state: "IN_PROGRESS", questionsById: changed })).status).toBe(200);

    // The worker writes the latest state to the DB.
    await waitFor("autosave in DB", async () => {
      const r = await db.testQuestionAttemptStatus.findFirst({ where: { testStatusId: testId, questionId: questions[1].id } });
      return r && JSON.stringify(r.userAnswer) === JSON.stringify(questions[1].correct);
    });
    expect(await db.testQuestionAttemptStatus.count({ where: { testStatusId: testId } })).toBe(6);

    // Reload: every saved answer comes back.
    const reload = await s.api.get(`/api/testStatus/getPaper?testStatusId=${testId}`);
    expect(reload.status).toBe(200);
    expect(JSON.stringify(reload.data)).toContain(questions[1].id);

    // Submit everything.
    const all = { ...answersFor(questions), [questions[1].id]: { ...first[questions[1].id], userAnswer: questions[1].correct } };
    const submit = await s.api.post("/api/testStatus/submitTest", { testId, timeLeft: 5_400, questionsById: all });
    expect(submit.status).toBe(200);
    const shown = submit.data;
    const expected = evaluatePaper({
      paperId, exam: "JEE_MAIN", paperDuration: 180, timeLeft: 5_400,
      questions: questions.map((q) => ({ id: q.id, type: q.type, correctAnswer: q.correct, positiveMarks: 4, negativeMarks: q.type === "Integer" ? 0 : 1, subjectName: q.subject, chapterId: null, chapterName: null })),
      answers: Object.values(all),
    });
    expect(shown.overall).toMatchObject({ totalScore: expected.overall.totalScore, totalAttempted: expected.overall.totalAttempted, totalTimeTaken: 5_400 });

    // The DB has COMPLETED + every answer as soon as submit returns.
    expect((await db.testStatus.findUnique({ where: { id: testId } })).status).toBe("COMPLETED");
    expect(await db.testQuestionAttemptStatus.count({ where: { testStatusId: testId } })).toBe(questions.length);

    // Worker builds analytics; the report page then reads the DB.
    await waitFor("analytics", () => db.testAttemptSummary.findFirst({ where: { testStatusId: testId } }));
    const page = await waitFor("report from DB", async () => {
      const r = await s.api.get(`/api/analytics/test?testId=${testId}`);
      return r.status === 200 && r.message !== "Test data from cache" ? r : null;
    });
    for (const k of ["totalScore", "maxScore", "totalAttempted", "totalCorrect", "overallAccuracy", "totalTimeTaken"]) {
      expect(Number(page.data.overall[k]), k).toBe(Number(shown.overall[k]));
    }
    for (const sub of ["math", "physics", "chemistry"]) {
      expect(Number(page.data[sub].marks), sub).toBe(Number(shown[sub].marks));
    }

    // A late autosave can't change a submitted test.
    const late = await s.api.post("/api/testStatus/update", { testId, paperId, timeLeft: 1, state: "IN_PROGRESS", questionsById: { [questions[0].id]: { ...all[questions[0].id], userAnswer: ["D"] } } });
    expect(late.message).toBe("Test already submitted");
    const q0 = await db.testQuestionAttemptStatus.findFirst({ where: { testStatusId: testId, questionId: questions[0].id } });
    expect(q0.userAnswer).toEqual(all[questions[0].id].userAnswer);

    // A second submit (double click) changes nothing.
    expect((await s.api.post("/api/testStatus/submitTest", { testId, timeLeft: 1, questionsById: all })).message).toBe("Test already submitted");
  });

  it("worker killed after writing analytics, before acking: redelivered, counted once", async () => {
    await stop(worker);
    worker = await startWorker({ PAUSE_AFTER_ANALYTICS_MS: "60000" }, [path.resolve(__dirname, "../helpers/pauseAfterAnalytics.js")]);

    const s = await newStudent();
    const testId = (await s.api.post("/api/testStatus/create", { paperId })).data.testId;
    const submit = await s.api.post("/api/testStatus/submitTest", { testId, timeLeft: 3_000, questionsById: answersFor(questions, 1) });
    expect(submit.status).toBe(200);

    await waitFor("analytics committed", () => /analytics committed, pausing/.test(worker!.output()), 60_000);
    await stop(worker, "SIGKILL"); // crash: the message was never acked

    worker = await startWorker(); // RabbitMQ redelivers to the new worker
    await waitFor("redelivered message handled", () => new RegExp(`Test ${testId} analytics built`).test(worker!.output()), 60_000);

    expect(await db.testAttemptSummary.count({ where: { testStatusId: testId } })).toBe(1);
    const overall = await db.studentOverallAnalytics.findUnique({ where: { studentId: s.studentId } });
    expect(overall.testAttempts).toBe(submit.data.overall.totalAttempted); // added once, not twice
    expect(overall.uniqueTestAttempts).toBe(1);
  });
});
