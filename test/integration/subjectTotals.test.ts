// Dashboard "x / N solved": N per subject. It used to come from
// subjects.totalQuestion, which no code updated (0 on a fresh DB).
// Only questions students can see count (not Draft or Hidden papers).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { waitForRedis } from "../../src/lib/redisBootstrap";
import { closeSharedClients } from "../../src/lib/shutdown";
import { subject } from "../../src/repositories/subject.db";
import { questionMetaCache } from "../../src/services/questionMetaCache";
import { seedPaper, tag } from "../helpers/seed";
import { VISIBLE_QUESTION } from "../../src/utils/paperVisibility";

const db: any = database;

async function countsInDb() {
  const subjects = await db.subjects.findMany({ select: { id: true, name: true } });
  const out: Record<string, number> = {};
  for (const s of subjects) out[s.name] = await db.questions.count({ where: { AND: [{ subjectId: s.id }, VISIBLE_QUESTION] } });
  return out;
}

beforeAll(async () => {
  await waitForRedis({ maxAttempts: 20 });
});
afterAll(async () => {
  for (const [, step] of closeSharedClients()) await Promise.resolve(step(Date.now() + 5000)).catch(() => {});
});

describe("subject question totals", () => {
  it("match the questions in the DB, and follow new uploads", async () => {
    await seedPaper(db, tag(), 2);
    await questionMetaCache.invalidate();
    const before = await subject.readingAllSubjects();
    const inDb = await countsInDb();
    for (const name of ["Physics", "Chemistry", "Mathematics"]) {
      expect(inDb[name]).toBeGreaterThan(0);
      expect(before[name].totalQuestion).toBe(inDb[name]);
    }

    // A new paper: the admin write path calls invalidate(), as here.
    await seedPaper(db, tag(), 3);
    await questionMetaCache.invalidate();
    const after = await subject.readingAllSubjects();
    expect(after.Physics.totalQuestion).toBe(before.Physics.totalQuestion + 3);

    // A Draft paper's questions don't count until it is published.
    const draft = await seedPaper(db, tag(), 4);
    await db.papers.update({ where: { id: draft.paperId }, data: { status: "Draft" } });
    await questionMetaCache.invalidate();
    expect((await subject.readingAllSubjects()).Physics.totalQuestion).toBe(after.Physics.totalQuestion);
    await db.papers.update({ where: { id: draft.paperId }, data: { status: "Published" } });
    await questionMetaCache.invalidate();
    expect((await subject.readingAllSubjects()).Physics.totalQuestion).toBe(after.Physics.totalQuestion + 4);
  });
});
