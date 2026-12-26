// =================================================================
// services/admin/paperJson.ts
// Checks a paper's questions JSON before anything is saved (ADMIN_PLAN.md
// §2.2, fix U1). The JSON is the same one pasted into Postman today:
//   { "paperId": "...", "data": { "results": [ { "_id": "Physics", "questions": [...] } ] } }
// (with or without "paperId"/"data"). No database or network here: the
// caller passes the chapters it knows, so this is fast and easy to test.
//
// Numbering is the same as the old upload: subjects in the JSON's order,
// questions in order, counting from 1 across the whole paper.
// =================================================================

import { questionType } from "@prisma/client";
import { htmlParser } from "../../utils/htmlPraser";
import { questionFormatFor } from "../questionFormat";

export type SubjectName = "Physics" | "Chemistry" | "Mathematics";
export const SUBJECTS: SubjectName[] = ["Physics", "Chemistry", "Mathematics"];

/** The most questions one batch request may carry (fix U2). */
export const BATCH_MAX = 10;

export interface KnownChapter {
  id: string;
  name: string;
  subject: SubjectName;
}

export interface Issue {
  /** Question number; absent for problems with the whole JSON. */
  number?: number;
  message: string;
}

export interface QuestionSummary {
  number: number;
  subject: SubjectName | null;
  type: questionType | null;
  chapter: string;
  /** The chapter it will be saved under (exact name), if known. */
  chapterId: string | null;
  marks: number;
  negMarks: number;
  images: number;
  isBonus: boolean;
  isOutOfSyllabus: boolean;
  hasSolution: boolean;
  /** Plain-text start of the question, for lists. */
  preview: string;
  errors: string[];
  warnings: string[];
}

export interface UnknownChapter {
  name: string;
  subject: SubjectName | null;
  group: string;
  numbers: number[];
}

export interface PaperJsonReport {
  /** True when nothing blocks the upload. */
  ok: boolean;
  summary: {
    total: number;
    bySubject: Record<string, number>;
    byType: Record<string, number>;
    totalMarks: number;
    images: number;
    bonus: number;
    outOfSyllabus: number;
    withoutSolution: number;
  };
  questions: QuestionSummary[];
  /** Problems with the JSON as a whole (not one question). */
  errors: Issue[];
  /** Things to look at that don't block the upload. */
  warnings: Issue[];
  unknownChapters: UnknownChapter[];
}

export class PaperJsonError extends Error {}

/** One question as it appears in the JSON, with its number. */
export interface NumberedQuestion {
  number: number;
  /** The subject block's _id, used when the question has no subject. */
  blockSubject: unknown;
  raw: any;
}

/**
 * Accepts every shape people paste: the Postman body, `{ data: { results } }`,
 * `{ results }`, or the results array itself.
 */
export function readBlocks(input: unknown): any[] {
  let value: any = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (err: any) {
      throw new PaperJsonError(`This isn't valid JSON: ${err?.message ?? "parse error"}`);
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value) && value.data !== undefined) value = value.data;
  if (value && typeof value === "object" && !Array.isArray(value) && value.results !== undefined) value = value.results;
  if (!Array.isArray(value)) {
    throw new PaperJsonError('Expected { "results": [ { "_id": "Physics", "questions": [...] }, ... ] }.');
  }
  return value;
}

export function numberQuestions(blocks: any[]): NumberedQuestion[] {
  const out: NumberedQuestion[] = [];
  let n = 1;
  blocks.forEach((block, i) => {
    if (!block || typeof block !== "object" || !Array.isArray(block.questions)) {
      throw new PaperJsonError(`Subject block ${i + 1}${block?._id ? ` (${block._id})` : ""} has no "questions" list.`);
    }
    for (const raw of block.questions) out.push({ number: n++, blockSubject: block._id, raw });
  });
  return out;
}

export function subjectFrom(value: unknown): SubjectName | null {
  const s = typeof value === "string" ? value.toLowerCase().trim() : "";
  if (s === "physics") return "Physics";
  if (s === "chemistry") return "Chemistry";
  if (s === "mathematics" || s === "maths" || s === "math") return "Mathematics";
  return null;
}

const text = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
const plain = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const isBlank = (html: string) => plain(html) === "" && !/<img\b/i.test(html);

/** Image addresses in one HTML field, as the upload will find them. */
function imagesIn(html: string): string[] {
  if (!html) return [];
  return htmlParser.processContent(html).images.map((i) => i.originalUrl);
}

const KNOWN_INTEGER_TYPES = new Set(["integer", "int", "numerical", "numeric", "nat"]);

export interface CheckOptions {
  /** Chapters by lower-case name. */
  chapters: Map<string, KnownChapter>;
}

/** Checks one question. Used by validate and again by every batch save. */
export function checkQuestion(nq: NumberedQuestion, opts: CheckOptions): QuestionSummary {
  const q = nq.raw ?? {};
  const errors: string[] = [];
  const warnings: string[] = [];
  const en = q?.question?.en;

  const subject = subjectFrom(q.subject) ?? (q.subject == null ? subjectFrom(nq.blockSubject) : null);
  if (!subject) errors.push(`Subject "${text(q.subject ?? nq.blockSubject)}" isn't Physics, Chemistry or Mathematics.`);

  const rawType = typeof q.type === "string" ? q.type.trim().toLowerCase() : "";
  if (!rawType) errors.push('"type" is missing (mcq, mcqm or integer).');
  const isMcq = rawType === "mcq";
  const isMcqm = rawType === "mcqm";
  const isChoice = isMcq || isMcqm;

  if (!en || typeof en !== "object") {
    errors.push('"question.en" is missing.');
  }
  const content = text(en?.content);
  const passage = text(en?.comprehension);
  const explanation = text(en?.explanation);
  const options: any[] = Array.isArray(en?.options) ? en.options : [];
  const type = rawType ? questionFormatFor(isMcq ? "mcq" : isMcqm ? "mcqm" : "integer", en?.comprehension != null && passage !== "") : null;

  if (en && isBlank(content)) errors.push("The question text is empty.");

  // Marks are stored as whole numbers; the sign of negMarks doesn't matter
  // (scoring uses its size).
  const marks = Number(q.marks);
  const negMarks = q.negMarks == null || q.negMarks === "" ? 0 : Number(q.negMarks);
  if (!Number.isInteger(marks) || marks <= 0) errors.push(`"marks" must be a whole number above 0 (got ${JSON.stringify(q.marks)}).`);
  if (!Number.isInteger(negMarks)) errors.push(`"negMarks" must be a whole number (got ${JSON.stringify(q.negMarks)}).`);

  const isBonus = q.isBonus === true || q.isBonus === "true";
  const isOutOfSyllabus = q.isOutOfSyllabus === true || q.isOutOfSyllabus === "true";

  // Answers, as the old upload builds them: correct_options + answer.
  const answers: string[] = [
    ...(Array.isArray(en?.correct_options) ? en.correct_options : []),
    ...(en?.answer != null && en?.answer !== "" ? [en.answer] : []),
  ]
    .map((a: unknown) => text(a).trim())
    .filter(Boolean);

  if (isChoice) {
    const letters = options.map((o) => text(o?.identifier).trim());
    if (options.length < 2) errors.push(`A choice question needs at least 2 options (has ${options.length}).`);
    if (options.length > 4) errors.push(`Only 4 options (A–D) can be saved (has ${options.length}).`);
    options.forEach((o, i) => {
      const letter = letters[i];
      if (!/^[A-D]$/.test(letter)) errors.push(`Option ${i + 1} needs a letter A–D as "identifier" (has ${JSON.stringify(o?.identifier ?? null)}).`);
      if (isBlank(text(o?.content))) errors.push(`Option ${letter || i + 1} is empty.`);
    });
    if (new Set(letters).size !== letters.length) errors.push("Two options have the same letter.");
    if (answers.length === 0 && !isBonus) errors.push("No correct option is given.");
    if (isMcq && answers.length > 1) errors.push(`A single-correct question has ${answers.length} correct options (${answers.join(", ")}). Use "mcqm" for multiple.`);
    for (const a of answers) {
      if (!letters.includes(a)) {
        const caseOnly = letters.find((l) => l.toLowerCase() === a.toLowerCase());
        errors.push(caseOnly ? `Correct option "${a}" must be written "${caseOnly}".` : `Correct option "${a}" isn't one of the options (${letters.join(", ") || "none"}).`);
      }
    }
    if (answers.length === 0 && isBonus) warnings.push("No correct option (it's a bonus question, so everyone gets the marks).");
  } else if (rawType) {
    if (!KNOWN_INTEGER_TYPES.has(rawType)) warnings.push(`Type "${q.type}" is saved as an integer question.`);
    if (answers.length === 0) {
      if (isBonus) warnings.push("No answer (it's a bonus question, so everyone gets the marks).");
      else errors.push("No answer is given.");
    }
    for (const a of answers) {
      if (Number.isNaN(parseFloat(a))) errors.push(`Answer "${a}" isn't a number, so no student answer could match it.`);
    }
    if (options.length > 0) warnings.push("It has options but is an integer question; the options won't be shown.");
  }

  // Chapter: must exist, and be of the same subject (the old upload saved
  // the question under the chapter's subject, whatever "subject" said).
  const chapterName = text(q.chapter).trim();
  let chapterId: string | null = null;
  if (!chapterName) errors.push('"chapter" is missing.');
  else {
    const known = opts.chapters.get(chapterName.toLowerCase());
    if (known) {
      chapterId = known.id;
      if (subject && known.subject !== subject) errors.push(`Chapter "${known.name}" is a ${known.subject} chapter, but the question is ${subject}.`);
    }
  }

  // Images: every one must have a full address so the upload can fetch it.
  const fields = [content, passage, explanation, ...options.map((o) => text(o?.content))];
  const urls = fields.flatMap(imagesIn);
  urls.forEach((url, i) => {
    if (!/^(https?:|data:image\/)/i.test(url)) errors.push(`Image ${i + 1} has no full web address (${url.slice(0, 80)}).`);
  });

  return {
    number: nq.number,
    subject,
    type,
    chapter: chapterName,
    chapterId,
    marks: Number.isFinite(marks) ? marks : 0,
    negMarks: Number.isFinite(negMarks) ? negMarks : 0,
    images: urls.length,
    isBonus,
    isOutOfSyllabus,
    hasSolution: !isBlank(explanation),
    preview: plain(content).slice(0, 140),
    errors,
    warnings,
  };
}

/** The whole report for the validate step. */
export function checkPaperJson(input: unknown, opts: CheckOptions): PaperJsonReport {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  let numbered: NumberedQuestion[] = [];
  try {
    numbered = numberQuestions(readBlocks(input));
  } catch (err) {
    if (!(err instanceof PaperJsonError)) throw err;
    errors.push({ message: err.message });
  }
  if (errors.length === 0 && numbered.length === 0) errors.push({ message: "There are no questions in this JSON." });

  const questions = numbered.map((nq) => checkQuestion(nq, opts));

  // Same question twice (what happened to JEE Advanced 2025 Paper 2).
  const seen = new Map<string, number>();
  for (const nq of numbered) {
    const en = nq.raw?.question?.en;
    const key = plain(text(en?.content)).toLowerCase() + "|" + (Array.isArray(en?.options) ? en.options.map((o: any) => plain(text(o?.content))).join("|") : "");
    if (key.length < 12) continue;
    const first = seen.get(key);
    if (first !== undefined) warnings.push({ number: nq.number, message: `Looks the same as Q${first}.` });
    else seen.set(key, nq.number);
  }

  const unknown = new Map<string, UnknownChapter>();
  for (const s of questions) {
    if (!s.chapter || s.chapterId) continue;
    const key = s.chapter.toLowerCase();
    const entry = unknown.get(key) ?? { name: s.chapter, subject: s.subject, group: text(numbered[s.number - 1]?.raw?.chapterGroup).trim(), numbers: [] };
    entry.numbers.push(s.number);
    unknown.set(key, entry);
  }

  for (const s of questions) {
    for (const message of s.warnings) warnings.push({ number: s.number, message });
  }

  const count = (pick: (s: QuestionSummary) => string | null) =>
    questions.reduce<Record<string, number>>((acc, s) => {
      const k = pick(s);
      if (k) acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});

  const blocked = errors.length > 0 || questions.some((s) => s.errors.length > 0) || unknown.size > 0;
  return {
    ok: !blocked,
    summary: {
      total: questions.length,
      bySubject: count((s) => s.subject),
      byType: count((s) => s.type),
      totalMarks: questions.reduce((a, s) => a + (s.marks || 0), 0),
      images: questions.reduce((a, s) => a + s.images, 0),
      bonus: questions.filter((s) => s.isBonus).length,
      outOfSyllabus: questions.filter((s) => s.isOutOfSyllabus).length,
      withoutSolution: questions.filter((s) => !s.hasSolution).length,
    },
    questions,
    errors,
    warnings,
    unknownChapters: [...unknown.values()],
  };
}
