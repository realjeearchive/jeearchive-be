// Dashboard "x / N solved": N is now counted from the questions. Before, it
// came from subjects.totalQuestion, which no code ever updated.
import { describe, expect, it, vi } from "vitest";

// The module builds real clients on import; the tests pass fakes instead.
vi.mock("../../src/lib/database", () => ({ database: {} }));
vi.mock("../../src/lib/redis", () => ({ questionRedisclient: {} }));

import { QuestionMetaCache } from "../../src/services/questionMetaCache";

function fakes(counts: Record<string, number>) {
  const subjects = [
    { id: "s-p", name: "Physics" },
    { id: "s-c", name: "Chemistry" },
    { id: "s-m", name: "Mathematics" },
  ];
  let queries = 0;
  const db: any = {
    questions: {
      groupBy: async () => {
        queries++;
        return Object.entries(counts).map(([subjectId, n]) => ({ subjectId, _count: { _all: n } }));
      },
    },
    subjects: { findMany: async () => subjects },
  };
  let version = 0;
  const redis = { get: async () => String(version), incr: async () => ++version };
  return { db, redis, queries: () => queries, bump: () => version++ };
}

describe("subjectQuestionCounts", () => {
  it("counts questions per subject name; a subject with none is 0", async () => {
    const f = fakes({ "s-p": 7, "s-m": 2 });
    const cache = new QuestionMetaCache(f.db, () => f.redis);
    expect(await cache.subjectQuestionCounts(1_000)).toEqual({ Physics: 7, Chemistry: 0, Mathematics: 2 });
  });

  it("queries once, then serves from memory", async () => {
    const f = fakes({ "s-p": 1 });
    const cache = new QuestionMetaCache(f.db, () => f.redis);
    await cache.subjectQuestionCounts(1_000);
    await cache.subjectQuestionCounts(2_000);
    expect(f.queries()).toBe(1);
  });

  it("recounts after an admin change (here or in another process)", async () => {
    const counts: Record<string, number> = { "s-p": 1 };
    const f = fakes(counts);
    const cache = new QuestionMetaCache(f.db, () => f.redis);
    expect((await cache.subjectQuestionCounts(1_000)).Physics).toBe(1);

    counts["s-p"] = 2;
    await cache.invalidate(); // this process
    expect((await cache.subjectQuestionCounts(2_000)).Physics).toBe(2);

    counts["s-p"] = 3;
    f.bump(); // another process bumped the version
    expect((await cache.subjectQuestionCounts(20_000)).Physics).toBe(3);
    expect(f.queries()).toBe(3);
  });
});
