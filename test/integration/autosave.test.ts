// Autosave (steps 1.4, 3.2): answers merge in Redis; the worker writes only
// what changed since the last flush; submitted tests ignore late saves.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { waitForRedis } from "../../src/lib/redisBootstrap";
import { autosaveStore } from "../../src/services/autosaveStore";
import { autosaveFlushService } from "../../src/services/autosaveFlushService";
import { testStatus } from "../../src/repositories/testStatus.db";
import { closeSharedClients } from "../../src/lib/shutdown";
import { seedPaper, seedStudent, tag } from "../helpers/seed";

const db: any = database;
let studentId: string, paperId: string, qs: string[];
const meta = () => ({ paperId, timeLeft: 9000, activeSection: "Physics", activeQuestionId: qs[0], state: "IN_PROGRESS" });
const ans = (questionId: string, userAnswer: string[], timeSpent = 5) =>
  ({ questionId, userAnswer, isVisited: true, markedForReview: false, timeSpent, status: userAnswer.length ? "answered" : "notAnswered" });
const rows = async (testId: string) =>
  Object.fromEntries((await db.testQuestionAttemptStatus.findMany({ where: { testStatusId: testId } })).map((r: any) => [r.questionId, r]));

beforeAll(async () => {
  await waitForRedis({ maxAttempts: 20 });
  const t = tag();
  ({ paperId } = await seedPaper(db, t, 3).then((p) => ((qs = p.questions.map((q) => q.id)), p)));
  ({ studentId } = await seedStudent(db, t));
});
afterAll(async () => {
  for (const [, step] of closeSharedClients()) await Promise.resolve(step(Date.now() + 5000)).catch(() => {});
});

const newTest = async () => (await testStatus.startNewTestSession(studentId, paperId)).testId as string;

describe("Redis copy", () => {
  it("merges saves: later answers win, untouched questions stay", async () => {
    const testId = await newTest();
    const s1 = await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["A"]), ans(qs[1], ["B"])]);
    const s2 = await autosaveStore.save(studentId, testId, meta(), [ans(qs[1], ["C"]), ans(qs[2], ["A", "C"])]);
    expect([s1, s2]).toEqual([1, 2]);
    const snap = (await autosaveStore.read(studentId, testId))!;
    expect(snap.seq).toBe(2);
    expect(snap.questions.get(qs[0])).toMatchObject({ userAnswer: ["A"], seq: 1 });
    expect(snap.questions.get(qs[1])).toMatchObject({ userAnswer: ["C"], seq: 2 });
    expect(snap.questions.get(qs[2])).toMatchObject({ userAnswer: ["A", "C"], seq: 2 });
  });

  it("markFlushed never lowers flushedSeq", async () => {
    const testId = await newTest();
    for (let i = 0; i < 3; i++) await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], [String(i)])]);
    expect(await autosaveStore.markFlushed(studentId, testId, 3)).toBe(true);
    expect(await autosaveStore.markFlushed(studentId, testId, 1)).toBe(true);
    expect((await autosaveStore.read(studentId, testId))!.flushedSeq).toBe(3);
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["X"])]);
    expect(await autosaveStore.markFlushed(studentId, testId, 3)).toBe(false); // seq 4 not flushed yet
  });

  it("after submit, late autosaves are refused and change nothing", async () => {
    const testId = await newTest();
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["A"])]);
    await autosaveStore.markSubmitted(studentId, testId);
    expect(await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["D"])])).toBeNull();
    const snap = (await autosaveStore.read(studentId, testId))!;
    expect(snap.submitted).toBe(true);
    expect(snap.questions.size).toBe(0);
  });
});

describe("flush to the DB (seq guard)", () => {
  it("writes the latest state, then only what changed", async () => {
    const testId = await newTest();
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["A"], 10), ans(qs[1], ["B"], 20)]);
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[1], ["C"], 25)]);
    expect(await autosaveFlushService.flush(studentId, testId, 2)).toBe("flushed");
    let r = await rows(testId);
    expect(Object.keys(r)).toHaveLength(2);
    expect(r[qs[1]].userAnswer).toEqual(["C"]);
    expect(r[qs[1]].timeSpent).toBe(25);

    // Duplicate / retried message: nothing to write.
    expect(await autosaveFlushService.flush(studentId, testId, 2)).toBe("nothing");

    // Change one question: only it is written (q0 row untouched).
    const before = r[qs[0]].updated_at.getTime();
    await new Promise((res) => setTimeout(res, 20));
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[2], ["7"], 3)]);
    expect(await autosaveFlushService.flush(studentId, testId, 3)).toBe("flushed");
    r = await rows(testId);
    expect(Object.keys(r)).toHaveLength(3);
    expect(r[qs[0]].updated_at.getTime()).toBe(before);
    expect(r[qs[2]].userAnswer).toEqual(["7"]);
  });

  it("messages arriving out of order still end with the latest answers", async () => {
    const testId = await newTest();
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["A"])]);
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["D"])]);
    // The seq-2 message is processed first, then the stale seq-1 one.
    expect(await autosaveFlushService.flush(studentId, testId, 2)).toBe("flushed");
    expect(await autosaveFlushService.flush(studentId, testId, 1)).toBe("nothing");
    expect((await rows(testId))[qs[0]].userAnswer).toEqual(["D"]);
  });

  it("Redis copy missing or older than the message → caller applies the message itself", async () => {
    const testId = await newTest();
    expect(await autosaveFlushService.flush(studentId, testId, 1)).toBe("fallback");
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["A"])]);
    expect(await autosaveFlushService.flush(studentId, testId, 5)).toBe("fallback");
  });

  it("a second flush while one runs is retried, not lost", async () => {
    const testId = await newTest();
    await autosaveStore.save(studentId, testId, meta(), [ans(qs[0], ["A"])]);
    const release = (await autosaveStore.lock(studentId, testId))!;
    await expect(autosaveFlushService.flush(studentId, testId, 1)).rejects.toThrow(/already running/);
    await release();
    expect(await autosaveFlushService.flush(studentId, testId, 1)).toBe("flushed");
  });
});

describe("write-behind markers", () => {
  it("a save during a flush keeps the test marked", async () => {
    const testId = await newTest();
    await autosaveStore.markDirty(studentId, testId, 1000);
    await autosaveStore.markDirty(studentId, testId, 2000); // saved again later
    await autosaveStore.clearDirty(studentId, testId, 1500); // flush that read the 1000 state
    expect((await autosaveStore.dueForFlush(5000, 1000)).some((d) => d.testId === testId)).toBe(true);
    await autosaveStore.clearDirty(studentId, testId, 2000);
    expect((await autosaveStore.dueForFlush(5000, 1000)).some((d) => d.testId === testId)).toBe(false);
  });
});
