// =================================================================
// services/questionMetaCache.ts
// What grading needs about questions, kept in memory (plan step 4.1).
//
// Before: every test submit loaded the whole paper (75 questions joined
// with subjects, chapters, papers and exams) and every practice answer
// loaded its question the same way. Questions only change when an admin
// adds or deletes one, so each process now keeps a slim copy.
//
// Admin writes bump a version number in Redis (questionMeta:version). Every
// process checks it at most every few seconds and drops its copy when it
// changed, so all API replicas pick up a fix within VERSION_CHECK_MS. If
// Redis can't be reached, the copy is used for at most ENTRY_TTL_MS.
// =================================================================

import { PrismaClient } from "@prisma/client";
import { VISIBLE_QUESTION } from "../utils/paperVisibility";
import { database } from "../lib/database";
import { questionRedisclient } from "../lib/redis";

export const QUESTION_META_VERSION_KEY = "questionMeta:version";
const VERSION_CHECK_MS = 5_000;
const ENTRY_TTL_MS = 60 * 60_000;
const MAX_PAPERS = 300;
const MAX_QUESTIONS = 5_000;
const MAX_QUESTION_SUBJECTS = 60_000; // id -> subject name, ~100 bytes each
const MAX_CHAPTERS = 2_000;

/** Same field names as the old Prisma include, so callers don't change. */
const SELECT = {
  id: true,
  paperId: true,
  type: true,
  correctAnswer: true,
  positiveMarks: true,
  negativeMarks: true,
  subjectId: true,
  chapterId: true,
  isBonus: true, // step 7.5: full marks to everyone
  subjects: { select: { name: true } },
  chapters: { select: { id: true, name: true } },
  // totalDuration: real time used in the test report (step 7.4).
  papers: { select: { totalDuration: true, exam: { select: { name: true } } } },
} as const;

export type QuestionMeta = {
  id: string;
  paperId: string;
  type: any;
  correctAnswer: any;
  positiveMarks: number;
  negativeMarks: number;
  subjectId: string;
  chapterId: string | null;
  isBonus: boolean;
  subjects: { name: string };
  chapters: { id: string; name: string } | null;
  papers: { totalDuration: number | null; exam: { name: string } } | null;
};

type Entry<T> = { value: T; at: number };

/** Map in insertion order; oldest dropped first (a simple LRU). */
class Lru<T> {
  private map = new Map<string, Entry<T>>();
  constructor(private max: number) {}
  get(key: string, now: number): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (now - e.at > ENTRY_TTL_MS) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  set(key: string, value: T, now: number) {
    this.map.delete(key);
    this.map.set(key, { value, at: now });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}

export class QuestionMetaCache {
  private papers = new Lru<QuestionMeta[]>(MAX_PAPERS);
  private questions = new Lru<QuestionMeta | null>(MAX_QUESTIONS);
  // Dashboard lookups (step 4.2). null = not in the DB (e.g. deleted).
  private questionSubjects = new Lru<string | null>(MAX_QUESTION_SUBJECTS);
  private chapterInfo = new Lru<{ name: string; subject: string | null } | null>(MAX_CHAPTERS);
  // Questions per subject name (dashboard "x / N solved"). One query per
  // process until an admin change or ENTRY_TTL_MS.
  private subjectCounts: Entry<Record<string, number>> | null = null;
  private version: string | null = null;
  private checkedAt = 0;
  /** DB loads done (for metrics/tests). */
  loads = 0;

  constructor(
    private db: PrismaClient,
    private redis: () => any = () => questionRedisclient,
  ) {}

  private async checkVersion(now: number) {
    if (now - this.checkedAt < VERSION_CHECK_MS) return;
    this.checkedAt = now;
    try {
      const v = String((await this.redis().get(QUESTION_META_VERSION_KEY)) ?? "0");
      if (this.version !== null && v !== this.version) this.clearLocal();
      this.version = v;
    } catch {
      // Redis down: keep the copy (entries still expire after ENTRY_TTL_MS).
    }
  }

  private clearLocal() {
    this.papers.clear();
    this.questions.clear();
    this.questionSubjects.clear();
    this.chapterInfo.clear();
    this.subjectCounts = null;
  }

  /** All questions of a paper (what test grading needs). */
  async getPaper(paperId: string, now = Date.now()): Promise<QuestionMeta[]> {
    await this.checkVersion(now);
    const hit = this.papers.get(paperId, now);
    if (hit) return hit;
    this.loads++;
    const rows = (await this.db.questions.findMany({ where: { paperId }, select: SELECT })) as unknown as QuestionMeta[];
    // Don't cache an empty result: the paper may be uploading right now.
    if (rows.length) {
      this.papers.set(paperId, rows, now);
      for (const q of rows) this.questions.set(q.id, q, now);
    }
    return rows;
  }

  /** One question (what practice grading needs), or null if it doesn't exist. */
  async getQuestion(questionId: string, now = Date.now()): Promise<QuestionMeta | null> {
    await this.checkVersion(now);
    const hit = this.questions.get(questionId, now);
    if (hit !== undefined && hit !== null) return hit;
    this.loads++;
    const row = (await this.db.questions.findUnique({ where: { id: questionId }, select: SELECT })) as unknown as QuestionMeta | null;
    if (row) this.questions.set(questionId, row, now);
    return row;
  }

  /**
   * Subject name of each question id (step 4.2: unique-solved counts per
   * subject). Ids not in the DB are left out, as the old findMany did.
   * Only ids never seen before are queried.
   */
  async subjectNames(ids: string[], now = Date.now()): Promise<Map<string, string>> {
    await this.checkVersion(now);
    const out = new Map<string, string>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const hit = this.questionSubjects.get(id, now);
      if (hit === undefined) missing.push(id);
      else if (hit !== null) out.set(id, hit);
    }
    for (let i = 0; i < missing.length; i += 1000) {
      const chunk = missing.slice(i, i + 1000);
      this.loads++;
      const rows = await this.db.questions.findMany({
        where: { id: { in: chunk } },
        select: { id: true, subjects: { select: { name: true } } },
      });
      const found = new Map(rows.map((r: any) => [r.id, r.subjects?.name ?? null]));
      for (const id of chunk) {
        const name = found.get(id) ?? null;
        this.questionSubjects.set(id, name, now);
        if (name !== null) out.set(id, name);
      }
    }
    return out;
  }

  /** Name and subject of each chapter id (step 4.2: weak chapters). Unknown ids left out. */
  async chapters(ids: string[], now = Date.now()): Promise<Map<string, { name: string; subject: string | null }>> {
    await this.checkVersion(now);
    const out = new Map<string, { name: string; subject: string | null }>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const hit = this.chapterInfo.get(id, now);
      if (hit === undefined) missing.push(id);
      else if (hit !== null) out.set(id, hit);
    }
    if (missing.length) {
      this.loads++;
      const rows = await this.db.chapters.findMany({
        where: { id: { in: missing } },
        select: { id: true, name: true, subjects: { select: { name: true } } },
      });
      const found = new Map(rows.map((r: any) => [r.id, { name: r.name, subject: r.subjects?.name ?? null }]));
      for (const id of missing) {
        const info = found.get(id) ?? null;
        this.chapterInfo.set(id, info, now);
        if (info) out.set(id, info);
      }
    }
    return out;
  }

  /**
   * Number of questions per subject name, e.g. { Physics: 5494 }. Before,
   * the dashboard read subjects.totalQuestion, which no code ever updated
   * (0 on a fresh DB, a hand-set number in production).
   */
  async subjectQuestionCounts(now = Date.now()): Promise<Record<string, number>> {
    await this.checkVersion(now);
    if (this.subjectCounts && now - this.subjectCounts.at <= ENTRY_TTL_MS) return this.subjectCounts.value;
    this.loads++;
    const [groups, subjects] = await Promise.all([
      this.db.questions.groupBy({ by: ["subjectId"], where: VISIBLE_QUESTION, _count: { _all: true } }),
      this.db.subjects.findMany({ select: { id: true, name: true } }),
    ]);
    const nameOf = new Map(subjects.map((s: any) => [s.id, String(s.name)]));
    const value: Record<string, number> = {};
    for (const s of subjects) value[String(s.name)] = 0;
    for (const g of groups as any[]) {
      const name = nameOf.get(g.subjectId);
      if (name) value[name] = (value[name] ?? 0) + (g._count?._all ?? 0);
    }
    this.subjectCounts = { value, at: now };
    return value;
  }

  /**
   * Call after any admin change to questions, papers or chapters. Clears
   * this process now and every other process within VERSION_CHECK_MS.
   */
  async invalidate() {
    this.clearLocal();
    try {
      this.version = String(await this.redis().incr(QUESTION_META_VERSION_KEY));
    } catch (err: any) {
      console.error("questionMetaCache: version bump failed; other processes refresh within 1 h:", err?.message ?? err);
    }
  }
}

export const questionMetaCache = new QuestionMetaCache(database);
