// =================================================================
// services/admin/paperAdmin.ts
// Papers and their questions for the admin (ADMIN_PLAN.md §2–3, phase 1).
//
// Fixes over the old Postman upload:
//   U1  validate: a dry run of the JSON, nothing saved
//   U2  questions arrive in batches of up to 10 (short requests, progress)
//   U3/U4  totals are recounted from the saved questions, never guessed
//   U5  unknown chapters are refused, never created with made-up values
//   U6  an image that can't be fetched fails its question, with the reason
//   U7/U8  a question is saved by (paper, number): a retry or a second
//       paste replaces it instead of adding a copy
//   U9  new papers are Drafts; students see Published papers only
//   U10 paper details can be edited
// =================================================================

import { ExamName, PaperStatus, PrismaClient } from "@prisma/client";
import { database } from "../../lib/database";
import { question } from "../../repositories/question.db";
import { ImageUploadError } from "../imageService";
import { questionService } from "../questionService";
import { clearPaperCaches } from "./adminCache";
import { AdminError, badRequest, notFound } from "./errors";
import { PaperDetailsInput, readNewPaper, readPaperChanges, readStatus, toCalendarDate } from "./paperDetails";
import { BATCH_MAX, checkPaperJson, checkQuestion, KnownChapter, PaperJsonReport } from "./paperJson";

export interface BatchItemResult {
  number: number;
  ok: boolean;
  questionId?: string;
  /** Why it failed, in plain words. */
  error?: string;
  images?: number;
}

type Db = PrismaClient;

const PAPER_SELECT = {
  id: true,
  year: true,
  month: true,
  day: true,
  date: true,
  shift: true,
  session: true,
  mode: true,
  totalDuration: true,
  totalMarks: true,
  totalQuestions: true,
  status: true,
  created_at: true,
  updated_at: true,
  exam: { select: { name: true } },
} as const;

export class PaperAdminService {
  constructor(
    private db: Db = database,
    /** Turns one JSON question into stored HTML + Backblaze images. */
    private processQuestion = (raw: any, exam: string) => questionService.htmlContentQuestions(raw, { strict: true, exam }),
  ) {}

  // ── chapters known to the upload ─────────────────────────────────
  async knownChapters(): Promise<Map<string, KnownChapter & { subjectId: string; class: number }>> {
    const rows = await this.db.chapters.findMany({
      select: { id: true, name: true, subjectId: true, class: true, subjects: { select: { name: true } } },
    });
    return new Map(
      rows.map((c) => [c.name.toLowerCase(), { id: c.id, name: c.name, subject: c.subjects.name as KnownChapter["subject"], subjectId: c.subjectId, class: c.class }]),
    );
  }

  /** U1: the dry run. Nothing is written. */
  async validate(input: unknown): Promise<PaperJsonReport> {
    return checkPaperJson(input, { chapters: await this.knownChapters() });
  }

  // ── list and detail ──────────────────────────────────────────────
  async list(filters: { exam?: unknown; year?: unknown; status?: unknown } = {}) {
    const where: any = {};
    if (filters.exam !== undefined && filters.exam !== "") {
      if (!Object.values(ExamName).includes(filters.exam as ExamName)) throw badRequest("Unknown exam.");
      where.exam = { name: filters.exam };
    }
    if (filters.year !== undefined && filters.year !== "") {
      const y = Number(filters.year);
      if (!Number.isInteger(y)) throw badRequest("Year must be a number.");
      where.year = y;
    }
    if (filters.status !== undefined && filters.status !== "") where.status = readStatus(filters.status);

    const papers = await this.db.papers.findMany({ where, select: PAPER_SELECT, orderBy: [{ year: "desc" }, { created_at: "desc" }] });
    const ids = papers.map((p) => p.id);
    const [perSubject, attempts, subjects] = await Promise.all([
      ids.length ? this.db.questions.groupBy({ by: ["paperId", "subjectId"], where: { paperId: { in: ids } }, _count: { _all: true } }) : [],
      ids.length ? this.db.testStatus.groupBy({ by: ["paperId"], where: { paperId: { in: ids } }, _count: { _all: true } }) : [],
      this.db.subjects.findMany({ select: { id: true, name: true } }),
    ]);
    const subjectName = new Map(subjects.map((s) => [s.id, s.name as string]));
    const attemptsBy = new Map((attempts as any[]).map((a) => [a.paperId, a._count._all as number]));
    const countsBy = new Map<string, Record<string, number>>();
    for (const g of perSubject as any[]) {
      const m = countsBy.get(g.paperId) ?? {};
      const name = subjectName.get(g.subjectId) ?? "Other";
      m[name] = (m[name] ?? 0) + g._count._all;
      countsBy.set(g.paperId, m);
    }
    return papers.map((p) => this.shape(p, { bySubject: countsBy.get(p.id) ?? {}, attempts: attemptsBy.get(p.id) ?? 0 }));
  }

  private shape(p: any, extra: { bySubject: Record<string, number>; attempts: number }) {
    return {
      id: p.id,
      exam: p.exam.name as ExamName,
      year: p.year,
      session: p.session,
      shift: p.shift,
      date: p.date,
      day: p.day,
      month: p.month,
      calendarDate: toCalendarDate(p),
      mode: p.mode,
      totalDuration: p.totalDuration,
      totalMarks: p.totalMarks ?? 0,
      totalQuestions: p.totalQuestions ?? 0,
      status: p.status,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      bySubject: extra.bySubject,
      attempts: extra.attempts,
    };
  }

  /** Details + every question with answers, solutions and image links. */
  async get(id: string) {
    const p = await this.db.papers.findUnique({ where: { id }, select: PAPER_SELECT });
    if (!p) throw notFound("Paper");
    const [rows, attempts, completed] = await Promise.all([
      this.db.questions.findMany({
        where: { paperId: id },
        orderBy: { questionNumber: "asc" },
        include: {
          options: true,
          solution: true,
          subjects: { select: { name: true } },
          chapters: { select: { id: true, name: true, isJeeAdvanced: true, isJeeMain: true, chapterNumber: true } },
        },
      }),
      this.db.testStatus.count({ where: { paperId: id } }),
      this.db.testStatus.count({ where: { paperId: id, status: "COMPLETED" } }),
    ]);
    const bySubject: Record<string, number> = {};
    const questions = rows.map((q: any) => {
      const f = question.formatForAdmin(q);
      bySubject[f.subject] = (bySubject[f.subject] ?? 0) + 1;
      return {
        id: f.id,
        number: f.questionNumber,
        type: f.type,
        subject: f.subject,
        chapter: f.chapter,
        chapterId: f.chapterId,
        positiveMarks: f.positiveMarks,
        negativeMarks: f.negativeMarks,
        isBonus: f.isBonus,
        isOutOfSyllabus: f.isOutOfSyllabus,
        correctAnswer: f.correctAnswer,
        content: f.content,
        comprehensionContent: f.comprehensionContent || null,
        options: f.options
          ? (["A", "B", "C", "D"] as const)
              .map((l) => ({ identifier: l, content: f.options[`option${l}text`] ?? "" }))
              .filter((o) => o.content !== "")
          : [],
        solution: f.solution?.text ?? "",
      };
    });
    return { ...this.shape(p, { bySubject, attempts }), completedAttempts: completed, questions };
  }

  // ── create, edit, status, delete ─────────────────────────────────
  private async examId(name: ExamName): Promise<string> {
    const exam = await this.db.exam.upsert({ where: { name }, create: { name }, update: {}, select: { id: true } });
    return exam.id;
  }

  private async assertNoTwin(cols: { examId: string; year: number; session: any; shift: any; date: string; month: any }, exceptId?: string) {
    const twin = await this.db.papers.findFirst({
      where: { examId: cols.examId, year: cols.year, session: cols.session, shift: cols.shift, date: cols.date, month: cols.month, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
      select: { id: true },
    });
    if (twin) throw new AdminError(409, "A paper with this exam, date, session and shift already exists.", "DUPLICATE", { paperId: twin.id });
  }

  /** U9: new papers start as Drafts. */
  async create(input: PaperDetailsInput) {
    const cols = readNewPaper(input);
    const examId = await this.examId(cols.exam);
    await this.assertNoTwin({ ...cols, examId });
    const created = await this.db.papers.create({
      data: {
        examId,
        year: cols.year,
        month: cols.month,
        day: cols.day,
        date: cols.date,
        session: cols.session,
        shift: cols.shift,
        mode: cols.mode,
        totalDuration: cols.totalDuration,
        status: PaperStatus.Draft,
      },
      select: { id: true },
    });
    await clearPaperCaches(created.id);
    return this.get(created.id);
  }

  /** U10: edit details. */
  async update(id: string, input: PaperDetailsInput) {
    const current = await this.db.papers.findUnique({ where: { id }, select: { id: true, examId: true, year: true, session: true, shift: true, date: true, month: true } });
    if (!current) throw notFound("Paper");
    const changes = readPaperChanges(input);
    const { exam, ...rest } = changes;
    const data: any = { ...rest };
    if (exam) data.examId = await this.examId(exam);
    await this.assertNoTwin({ ...current, year: current.year ?? 0, ...data }, id);
    await this.db.papers.update({ where: { id }, data });
    await clearPaperCaches(id);
    return this.get(id);
  }

  async setStatus(id: string, value: unknown) {
    const status = readStatus(value);
    const p = await this.db.papers.findUnique({ where: { id }, select: { id: true, status: true } });
    if (!p) throw notFound("Paper");
    if (status === PaperStatus.Published) {
      const count = await this.db.questions.count({ where: { paperId: id } });
      if (count === 0) throw new AdminError(409, "A paper with no questions can't be published.", "EMPTY");
    }
    await this.db.papers.update({ where: { id }, data: { status } });
    await clearPaperCaches(id, await this.chapterIdsOf(id));
    return { id, status, previous: p.status };
  }

  /** Deletes the paper, its questions and every attempt at it. */
  async remove(id: string, force: boolean) {
    const p = await this.db.papers.findUnique({ where: { id }, select: { id: true } });
    if (!p) throw notFound("Paper");
    const attempts = await this.db.testStatus.count({ where: { paperId: id } });
    if (attempts > 0 && !force) {
      throw new AdminError(409, `Students attempted this paper ${attempts} time${attempts === 1 ? "" : "s"}. Deleting it deletes those attempts too.`, "ATTEMPTED", { attempts });
    }
    const chapterIds = await this.chapterIdsOf(id);
    await this.db.papers.delete({ where: { id } });
    await clearPaperCaches(id, chapterIds);
    return { id, deletedAttempts: attempts };
  }

  // ── questions ────────────────────────────────────────────────────
  private async chapterIdsOf(paperId: string): Promise<string[]> {
    const rows = await this.db.questions.findMany({ where: { paperId }, select: { chapterId: true }, distinct: ["chapterId"] });
    return rows.map((r) => r.chapterId).filter((c): c is string => !!c);
  }

  /** Questions can only change while no student has attempted the paper. */
  private async assertEditable(paperId: string) {
    const p = await this.db.papers.findUnique({ where: { id: paperId }, select: { id: true, exam: { select: { name: true } } } });
    if (!p) throw notFound("Paper");
    const attempts = await this.db.testStatus.count({ where: { paperId } });
    if (attempts > 0) {
      throw new AdminError(409, `Students attempted this paper ${attempts} time${attempts === 1 ? "" : "s"}, so its questions can't be changed.`, "ATTEMPTED", { attempts });
    }
    return p;
  }

  /** U3/U4: totals from the saved questions. */
  async recount(paperId: string) {
    const agg = await this.db.questions.aggregate({ where: { paperId }, _count: { _all: true }, _sum: { positiveMarks: true } });
    const totals = { totalQuestions: agg._count._all, totalMarks: agg._sum.positiveMarks ?? 0 };
    await this.db.papers.update({ where: { id: paperId }, data: totals });
    return totals;
  }

  /** U2/U5/U6/U7/U8: save up to 10 questions, each by its number. */
  async saveBatch(paperId: string, body: any): Promise<{ results: BatchItemResult[]; totals: { totalQuestions: number; totalMarks: number } }> {
    const items = Array.isArray(body?.questions) ? body.questions : null;
    if (!items || items.length === 0) throw badRequest('Send { "questions": [ { "number": 1, "question": {...} }, ... ] }.');
    if (items.length > BATCH_MAX) throw badRequest(`At most ${BATCH_MAX} questions per batch.`);
    const numbers = items.map((i: any) => i?.number);
    if (!numbers.every((n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000)) throw badRequest("Every question needs a number from 1 to 1000.");
    if (new Set(numbers).size !== numbers.length) throw badRequest("Two questions in the batch have the same number.");

    const paper = await this.assertEditable(paperId);
    const chapters = await this.knownChapters();
    const touchedChapters = new Set<string>();
    const results: BatchItemResult[] = [];

    for (const item of items) {
      const number: number = item.number;
      const summary = checkQuestion({ number, blockSubject: item.subject, raw: item.question }, { chapters });
      if (summary.errors.length) {
        results.push({ number, ok: false, error: summary.errors.join(" ") });
        continue;
      }
      if (!summary.chapterId) {
        results.push({ number, ok: false, error: `Chapter "${summary.chapter}" doesn't exist. Pick or create it first.` });
        continue;
      }
      const chapter = chapters.get(summary.chapter.toLowerCase())!;
      try {
        const formatted = await this.processQuestion(item.question, paper.exam.name);
        const data = question.questionCreateData(formatted, paperId, number, { id: chapter.id, subjectId: chapter.subjectId, class: chapter.class });
        const replaced = await this.db.$transaction(async (tx) => {
          const old = await tx.questions.findMany({ where: { paperId, questionNumber: number }, select: { id: true, chapterId: true } });
          if (old.length) await tx.questions.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
          await tx.questions.create({ data });
          return old;
        });
        for (const o of replaced) if (o.chapterId) touchedChapters.add(o.chapterId);
        touchedChapters.add(chapter.id);
        results.push({ number, ok: true, questionId: formatted.id, images: summary.images });
      } catch (err: any) {
        const message = err instanceof ImageUploadError ? err.message : `Couldn't save: ${String(err?.message ?? err).split("\n")[0]!.slice(0, 200)}`;
        console.error(`[admin] paper ${paperId} Q${number} failed:`, err?.message ?? err);
        results.push({ number, ok: false, error: message });
      }
    }

    const totals = await this.recount(paperId);
    await clearPaperCaches(paperId, touchedChapters);
    return { results, totals };
  }

  /** Before a full re-upload ("Replace questions"). */
  async clearQuestions(paperId: string) {
    await this.assertEditable(paperId);
    const chapterIds = await this.chapterIdsOf(paperId);
    const { count } = await this.db.questions.deleteMany({ where: { paperId } });
    const totals = await this.recount(paperId);
    await clearPaperCaches(paperId, chapterIds);
    return { deleted: count, totals };
  }

  async deleteQuestion(questionId: string) {
    const q = await this.db.questions.findUnique({ where: { id: questionId }, select: { id: true, paperId: true, chapterId: true, questionNumber: true } });
    if (!q) throw notFound("Question");
    if (q.paperId) await this.assertEditable(q.paperId);
    await this.db.questions.delete({ where: { id: questionId } });
    const totals = q.paperId ? await this.recount(q.paperId) : null;
    if (q.paperId) await clearPaperCaches(q.paperId, [q.chapterId]);
    return { id: q.id, paperId: q.paperId, number: q.questionNumber, totals };
  }
}

export const paperAdmin = new PaperAdminService();
