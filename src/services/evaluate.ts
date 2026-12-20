// =================================================================
// services/evaluate.ts: the ONE test evaluator (step 7.4).
//
// Before, the report shown right after submit (testEvaluationService) and
// the report stored by the worker (testSyncService) were computed by two
// different pieces of code with different rules, so a student could see
// one accuracy / time right after submitting and another later.
// Both now call evaluatePaper() with the same inputs: the paper's
// questions and the submitted answers (the worker reads the answers back
// from testQuestionAttemptStatus, which submit wrote).
//
// Pure: no DB, no Redis, no clock. Rules:
//   verdict      AnswerVerifyService (unchanged marking).
//   attempted    an answer was given (verdict is not "unattempted"),
//                whatever the UI status (answered + marked for review counts).
//   marks        correct: +positive; partial: the partial marks; wrong:
//                minus |negative| (the sign the uploader stored is ignored).
//   accuracy     correct / attempted, in %, 2 decimals (subject, type,
//                chapter and overall alike).
//   time         per subject/type/chapter: sum of time on its questions.
//                Overall: paper duration - time left (real time used) when
//                both are known, else the sum of question times.
//   avg time     overall time / number of questions in the paper.
//   totals       every question of the paper counts, answered or not.
//   bonus        (step 7.5) questions.isBonus: full positive marks for
//                everyone, as NTA does for dropped questions. Answered:
//                "correct". Not answered: stays "unattempted" (it doesn't
//                count as attempted or solved) but still gets the marks.
//                isOutOfSyllabus is NOT bonus: in a past paper it means
//                "not in today's syllabus" and the real exam marked it.
// =================================================================
import { AnswerVerifyService } from "./answerVerifyService";
import type {
  ChapterStat,
  OverallStats,
  QuestionTypeStat,
  SubjectStats,
  SummaryReport,
} from "../types/analytics.types";

export type Verdict = "correct" | "partial" | "wrong" | "unattempted";

export interface EvalQuestion {
  id: string;
  type: string;
  correctAnswer: unknown;
  positiveMarks: number | null | undefined;
  negativeMarks: number | null | undefined;
  subjectName: string | null | undefined;
  chapterId: string | null | undefined;
  chapterName: string | null | undefined;
  isBonus?: boolean | null;
}

export interface EvalAnswer {
  questionId: string;
  userAnswer?: unknown;
  timeSpent?: unknown;
  isVisited?: unknown;
  markedForReview?: unknown;
}

export interface EvalInput {
  paperId: string;
  exam: string;
  questions: EvalQuestion[];
  answers: EvalAnswer[];
  /** papers.totalDuration (minutes; values >= 1000 are taken as seconds). */
  paperDuration?: number | null;
  /** testStatus.timeLeft in seconds at submit. */
  timeLeft?: number | null;
}

export interface VerdictRow {
  questionId: string;
  type: string;
  isVisited: boolean;
  timeSpent: number;
  markedForReview: boolean;
  userAnswer: string[];
  verdict: Verdict;
  marks: number;
  totalPositiveMarks: number;
  totalNegativeMarks: number;
  subject: string | null;
  chapterId: string | null;
  chapterName: string | null;
  isBonus: boolean;
}

/** SubjectStats keeps the old `paritalMarks` key (stored + read by the frontend); `partialMarks` is the same value. */
export type EvaluatedSubject = SubjectStats & { partialMarks: number };

export interface EvaluatedReport extends SummaryReport {
  paperId: string;
  math: EvaluatedSubject;
  physics: EvaluatedSubject;
  chemistry: EvaluatedSubject;
  finalVerdict: VerdictRow[];
}

const QUESTION_TYPES = [
  "SingleCorrect",
  "MultiCorrect",
  "Integer",
  "ComprehensionSingleCorrect",
  "ComprehensionMultiCorrect",
  "ComprehensionInteger",
];

const verifier = new AnswerVerifyService();

const round2 = (n: number) => Number(n.toFixed(2));
const pct = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);

/** Answers as stored by submit: strings (finite numbers turned into strings). */
export function normaliseAnswer(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a) => typeof a === "string" || (typeof a === "number" && Number.isFinite(a)))
    .map((a) => String(a));
}

/** Seconds as stored by submit: whole, never negative. */
export function normaliseSeconds(raw: unknown): number {
  return Math.max(0, Math.floor(Number(raw) || 0));
}

/** Real time used: paper duration minus time left, or null if unknown. */
export function elapsedSeconds(paperDuration: unknown, timeLeft: unknown): number | null {
  if (typeof paperDuration !== "number" || !Number.isFinite(paperDuration)) return null;
  if (typeof timeLeft !== "number" || !Number.isFinite(timeLeft)) return null;
  // Same rule as reportService.getTime: small values are minutes.
  const durationSec = paperDuration < 1000 ? paperDuration * 60 : paperDuration;
  const used = durationSec - timeLeft;
  return used >= 0 ? Math.floor(used) : null;
}

type Acc = Omit<QuestionTypeStat, "accuracy">;
const emptyAcc = (): Acc => ({
  totalQuestions: 0,
  attempt: 0,
  correct: 0,
  partial: 0,
  wrong: 0,
  positiveMarks: 0,
  maxMarks: 0,
  partialMarks: 0,
  negativeMarks: 0,
  marks: 0,
  timeTaken: 0,
});

function add(acc: Acc, row: VerdictRow) {
  acc.totalQuestions++;
  acc.maxMarks += row.totalPositiveMarks;
  acc.timeTaken += row.timeSpent;
  if (row.verdict === "unattempted") {
    acc.positiveMarks += Math.max(0, row.marks); // a bonus question's free marks
    return;
  }
  acc.attempt++;
  if (row.verdict === "correct") {
    acc.correct++;
    acc.positiveMarks += row.marks;
  } else if (row.verdict === "partial") {
    acc.partial++;
    acc.partialMarks += row.marks;
  } else {
    acc.wrong++;
    acc.negativeMarks += Math.abs(row.marks);
  }
}

function finish(acc: Acc): QuestionTypeStat {
  return {
    ...acc,
    marks: acc.positiveMarks + acc.partialMarks - acc.negativeMarks,
    accuracy: pct(acc.correct, acc.attempt),
  };
}

function subjectStats(acc: Acc): EvaluatedSubject {
  const s = finish(acc);
  return {
    totalQuestions: s.totalQuestions,
    attempt: s.attempt,
    marks: s.marks,
    timeTaken: s.timeTaken,
    positiveMarks: s.positiveMarks,
    maxMarks: s.maxMarks,
    paritalMarks: s.partialMarks,
    partialMarks: s.partialMarks,
    negativeMarks: s.negativeMarks,
    correct: s.correct,
    partial: s.partial,
    wrong: s.wrong,
    accuracy: s.accuracy,
  };
}

export function evaluatePaper(input: EvalInput): EvaluatedReport {
  const answers = new Map<string, EvalAnswer>();
  for (const a of input.answers ?? []) if (a?.questionId) answers.set(a.questionId, a);

  const finalVerdict: VerdictRow[] = input.questions.map((q) => {
    const a = answers.get(q.id);
    const userAnswer = normaliseAnswer(a?.userAnswer);
    const positive = q.positiveMarks ?? 4;
    const negative = q.negativeMarks ?? 1;
    const isBonus = !!q.isBonus;
    const result = isBonus
      ? { verdict: (userAnswer.length > 0 ? "correct" : "unattempted") as Verdict, marks: positive }
      : verifier.questionResult(userAnswer, q.correctAnswer, q.type as any, positive, negative);
    return {
      questionId: q.id,
      type: q.type,
      isVisited: !!a?.isVisited,
      timeSpent: normaliseSeconds(a?.timeSpent),
      markedForReview: !!a?.markedForReview,
      userAnswer,
      verdict: result.verdict,
      marks: result.marks,
      totalPositiveMarks: positive,
      totalNegativeMarks: negative,
      subject: q.subjectName ?? null,
      chapterId: q.chapterId ?? null,
      chapterName: q.chapterName ?? null,
      isBonus,
    };
  });

  const subjects: Record<string, Acc> = { Mathematics: emptyAcc(), Physics: emptyAcc(), Chemistry: emptyAcc() };
  const types = new Map<string, Acc>();
  const chapters = new Map<string, { chapterName: string; subjectName: string; acc: Acc }>();
  const overall = emptyAcc();

  for (const row of finalVerdict) {
    add(overall, row);
    if (row.subject && subjects[row.subject]) add(subjects[row.subject], row);
    if (!types.has(row.type)) types.set(row.type, emptyAcc());
    add(types.get(row.type)!, row);
    if (row.chapterId) {
      if (!chapters.has(row.chapterId)) {
        chapters.set(row.chapterId, {
          chapterName: row.chapterName ?? "Unknown",
          subjectName: row.subject ?? "Unknown",
          acc: emptyAcc(),
        });
      }
      add(chapters.get(row.chapterId)!.acc, row);
    }
  }

  const questionTypes: Record<string, QuestionTypeStat> = {};
  const typeOrder = [...QUESTION_TYPES, ...[...types.keys()].filter((t) => !QUESTION_TYPES.includes(t))];
  for (const t of typeOrder) {
    const acc = types.get(t);
    if (acc) questionTypes[t] = finish(acc);
  }

  const chapterWise: ChapterStat[] = [...chapters.entries()]
    .map(([chapterId, c]) => ({ chapterId, chapterName: c.chapterName, subjectName: c.subjectName, ...finish(c.acc) }))
    .sort((a, b) => a.subjectName.localeCompare(b.subjectName) || a.chapterName.localeCompare(b.chapterName));

  const o = finish(overall);
  const totalTimeTaken = elapsedSeconds(input.paperDuration, input.timeLeft) ?? o.timeTaken;
  const overallStats: OverallStats = {
    totalQuestions: o.totalQuestions,
    totalAttempted: o.attempt,
    totalCorrect: o.correct,
    totalPartial: o.partial,
    overallAccuracy: o.accuracy,
    totalTimeTaken,
    averageTimePerQuestion: o.totalQuestions > 0 ? round2(totalTimeTaken / o.totalQuestions) : 0,
    totalScore: o.marks,
    maxScore: o.maxMarks,
  };

  return {
    paperId: input.paperId,
    exam: input.exam as any,
    math: subjectStats(subjects.Mathematics),
    physics: subjectStats(subjects.Physics),
    chemistry: subjectStats(subjects.Chemistry),
    overall: overallStats,
    questionTypes,
    chapterWise,
    finalVerdict,
  };
}

/** Builds evaluatePaper's questions from questionMetaCache rows. */
export function questionsFromMeta(meta: any[]): EvalQuestion[] {
  return meta.map((q) => ({
    id: q.id,
    type: q.type,
    correctAnswer: q.correctAnswer,
    positiveMarks: q.positiveMarks,
    negativeMarks: q.negativeMarks,
    subjectName: q.subjects?.name ?? null,
    chapterId: q.chapters?.id ?? q.chapterId ?? null,
    chapterName: q.chapters?.name ?? null,
    isBonus: !!q.isBonus,
  }));
}
