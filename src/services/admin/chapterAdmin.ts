// =================================================================
// services/admin/chapterAdmin.ts
// Chapters for the admin (ADMIN_PLAN.md §3.2): list with question counts,
// create properly (the upload no longer invents chapters, fix U5), edit,
// and merge a junk chapter into the right one.
// =================================================================

import { PrismaClient, SubjectName } from "@prisma/client";
import { database } from "../../lib/database";
import { clearChapterCaches } from "./adminCache";
import { AdminError, badRequest, notFound } from "./errors";

export interface ChapterInput {
  name?: unknown;
  subject?: unknown;
  group?: unknown;
  class?: unknown;
  chapterNumber?: unknown;
  isJeeMain?: unknown;
  isJeeAdvanced?: unknown;
}

const CLASSES = [11, 12];

function name(v: unknown): string {
  const s = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
  if (s.length < 2 || s.length > 120) throw badRequest("Name must be 2 to 120 characters.");
  return s;
}
function group(v: unknown): string {
  const s = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
  if (s.length < 2 || s.length > 80) throw badRequest("Group must be 2 to 80 characters.");
  return s;
}
function subject(v: unknown): SubjectName {
  if (typeof v === "string" && (Object.values(SubjectName) as string[]).includes(v)) return v as SubjectName;
  throw badRequest("Subject must be Physics, Chemistry or Mathematics.");
}
function classOf(v: unknown): number {
  const n = Number(v);
  if (!CLASSES.includes(n)) throw badRequest("Class must be 11 or 12.");
  return n;
}
function chapterNumber(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 200) throw badRequest("Chapter number must be 1 to 200.");
  return n;
}
function flag(v: unknown, label: string): boolean {
  if (typeof v === "boolean") return v;
  throw badRequest(`${label} must be true or false.`);
}

export class ChapterAdminService {
  constructor(private db: PrismaClient = database) {}

  async list(filters: { subject?: unknown } = {}) {
    const where: any = {};
    if (filters.subject !== undefined && filters.subject !== "") where.subjects = { name: subject(filters.subject) };
    const rows = await this.db.chapters.findMany({
      where,
      select: {
        id: true,
        name: true,
        group: true,
        class: true,
        chapterNumber: true,
        isJeeMain: true,
        isJeeAdvanced: true,
        subjects: { select: { name: true } },
        _count: { select: { questions: true } },
      },
      orderBy: [{ subjects: { name: "asc" } }, { group: "asc" }, { chapterNumber: "asc" }, { name: "asc" }],
    });
    return rows.map((c) => ({
      id: c.id,
      name: c.name,
      subject: c.subjects.name,
      group: c.group,
      class: c.class,
      chapterNumber: c.chapterNumber,
      isJeeMain: c.isJeeMain,
      isJeeAdvanced: c.isJeeAdvanced,
      questions: c._count.questions,
    }));
  }

  private async assertNameFree(n: string, exceptId?: string) {
    // Names are unique, and the upload matches them without case.
    const all = await this.db.chapters.findMany({ select: { id: true, name: true } });
    const twin = all.find((c) => c.name.toLowerCase() === n.toLowerCase() && c.id !== exceptId);
    if (twin) throw new AdminError(409, `A chapter called "${twin.name}" already exists.`, "DUPLICATE", { chapterId: twin.id });
  }

  private async subjectId(s: SubjectName): Promise<string> {
    const row = await this.db.subjects.upsert({ where: { name: s }, create: { name: s }, update: {}, select: { id: true } });
    return row.id;
  }

  async create(input: ChapterInput) {
    const data = {
      name: name(input.name),
      subject: subject(input.subject),
      group: group(input.group),
      class: classOf(input.class),
      chapterNumber: input.chapterNumber === undefined ? 1 : chapterNumber(input.chapterNumber),
      isJeeMain: input.isJeeMain === undefined ? true : flag(input.isJeeMain, "JEE Main"),
      isJeeAdvanced: input.isJeeAdvanced === undefined ? true : flag(input.isJeeAdvanced, "JEE Advanced"),
    };
    await this.assertNameFree(data.name);
    const created = await this.db.chapters.create({
      data: {
        name: data.name,
        subjectId: await this.subjectId(data.subject),
        group: data.group,
        class: data.class,
        chapterNumber: data.chapterNumber,
        isJeeMain: data.isJeeMain,
        isJeeAdvanced: data.isJeeAdvanced,
      },
      select: { id: true },
    });
    await clearChapterCaches({ ids: [created.id], names: [data.name], groups: [data.group], subjects: [data.subject] });
    return this.one(created.id);
  }

  async one(id: string) {
    const c = (await this.list()).find((x) => x.id === id);
    if (!c) throw notFound("Chapter");
    return c;
  }

  async update(id: string, input: ChapterInput) {
    const current = await this.one(id);
    const data: any = {};
    if (input.name !== undefined) data.name = name(input.name);
    if (input.group !== undefined) data.group = group(input.group);
    if (input.class !== undefined) data.class = classOf(input.class);
    if (input.chapterNumber !== undefined) data.chapterNumber = chapterNumber(input.chapterNumber);
    if (input.isJeeMain !== undefined) data.isJeeMain = flag(input.isJeeMain, "JEE Main");
    if (input.isJeeAdvanced !== undefined) data.isJeeAdvanced = flag(input.isJeeAdvanced, "JEE Advanced");
    if (input.subject !== undefined) {
      const s = subject(input.subject);
      if (s !== current.subject) {
        if (current.questions > 0) throw new AdminError(409, "A chapter with questions can't move to another subject. Merge it into a chapter of that subject instead.", "HAS_QUESTIONS");
        data.subjectId = await this.subjectId(s);
      }
    }
    if (Object.keys(data).length === 0) throw badRequest("Nothing to change.");
    if (data.name && data.name !== current.name) await this.assertNameFree(data.name, id);

    await this.db.$transaction(async (tx) => {
      await tx.chapters.update({ where: { id }, data });
      // Questions keep their chapter's class (used in reports).
      if (data.class !== undefined && data.class !== current.class) await tx.questions.updateMany({ where: { chapterId: id }, data: { class: data.class } });
    });
    const after = await this.one(id);
    await clearChapterCaches({
      ids: [id],
      names: [current.name, after.name],
      groups: [current.group, after.group],
      subjects: [current.subject, after.subject],
    });
    return after;
  }

  /**
   * Moves every question of `id` to `intoId`, then deletes `id`. Students'
   * answers stay (they belong to the questions); their per-chapter stats
   * for the deleted chapter go with it.
   */
  async merge(id: string, intoValue: unknown) {
    if (typeof intoValue !== "string" || !intoValue) throw badRequest('Send { "into": "<chapter id>" }.');
    if (intoValue === id) throw badRequest("A chapter can't be merged into itself.");
    const [from, into] = await Promise.all([this.one(id), this.one(intoValue)]);
    if (from.subject !== into.subject) throw new AdminError(409, `"${from.name}" is ${from.subject} and "${into.name}" is ${into.subject}; only chapters of the same subject can be merged.`, "SUBJECT_MISMATCH");

    const statsRows = await this.db.chapterAnalytics.count({ where: { chapterId: id } });
    const moved = await this.db.$transaction(async (tx) => {
      const r = await tx.questions.updateMany({ where: { chapterId: id }, data: { chapterId: into.id, class: into.class } });
      await tx.chapters.delete({ where: { id } });
      return r.count;
    });
    await clearChapterCaches({
      ids: [id, into.id],
      names: [from.name, into.name],
      groups: [from.group, into.group],
      subjects: [from.subject],
    });
    return { from: { id: from.id, name: from.name }, into: await this.one(into.id), movedQuestions: moved, removedStats: statsRows };
  }
}

export const chapterAdmin = new ChapterAdminService();
