// The one evaluator (steps 7.4, 7.5): every question type, partial marks,
// bonus, and the report numbers built on top.
import { describe, expect, it } from "vitest";
import { evaluatePaper, elapsedSeconds, normaliseAnswer, EvalQuestion } from "../../src/services/evaluate";

const q = (id: string, type: string, correctAnswer: string[], extra: Partial<EvalQuestion> = {}): EvalQuestion => ({
  id, type, correctAnswer, positiveMarks: 4, negativeMarks: 1,
  subjectName: "Physics", chapterId: "c1", chapterName: "Kinematics", ...extra,
});
const verdictOf = (questions: EvalQuestion[], answer: unknown) =>
  evaluatePaper({ paperId: "p", exam: "JEE_MAIN", questions, answers: [{ questionId: questions[0].id, userAnswer: answer }] }).finalVerdict[0];

describe("single-answer types (SingleCorrect, ComprehensionSingleCorrect)", () => {
  for (const type of ["SingleCorrect", "ComprehensionSingleCorrect"]) {
    it(`${type}: right +4, wrong -1, blank 0`, () => {
      const qs = [q("a", type, ["B"])];
      expect(verdictOf(qs, ["B"])).toMatchObject({ verdict: "correct", marks: 4 });
      expect(verdictOf(qs, ["C"])).toMatchObject({ verdict: "wrong", marks: -1 });
      expect(verdictOf(qs, [])).toMatchObject({ verdict: "unattempted", marks: 0 });
      expect(verdictOf(qs, undefined)).toMatchObject({ verdict: "unattempted", marks: 0 });
    });
  }
  it("two options for a single-answer question is wrong", () => {
    expect(verdictOf([q("a", "SingleCorrect", ["B"])], ["B", "C"]).verdict).toBe("wrong");
  });
});

describe("multi-answer types (MultiCorrect, ComprehensionMultiCorrect)", () => {
  for (const type of ["MultiCorrect", "ComprehensionMultiCorrect"]) {
    it(`${type}: all right = full, subset = +1 per option, any wrong option = negative`, () => {
      const qs = [q("m", type, ["A", "C", "D"], { negativeMarks: 2 })];
      expect(verdictOf(qs, ["D", "A", "C"])).toMatchObject({ verdict: "correct", marks: 4 });
      expect(verdictOf(qs, ["A", "C"])).toMatchObject({ verdict: "partial", marks: 2 });
      expect(verdictOf(qs, ["A"])).toMatchObject({ verdict: "partial", marks: 1 });
      expect(verdictOf(qs, ["A", "B"])).toMatchObject({ verdict: "wrong", marks: -2 });
      expect(verdictOf(qs, ["A", "A", " C "])).toMatchObject({ verdict: "partial", marks: 2 }); // duplicates/spaces ignored
    });
  }
});

describe("numerical types (Integer, ComprehensionInteger)", () => {
  for (const type of ["Integer", "ComprehensionInteger"]) {
    it(`${type}: compares numbers, not text`, () => {
      const qs = [q("n", type, ["12.5"], { negativeMarks: 0 })];
      expect(verdictOf(qs, ["12.50"]).verdict).toBe("correct");
      expect(verdictOf(qs, [" 12.5 "]).verdict).toBe("correct");
      expect(verdictOf(qs, [12.5]).verdict).toBe("correct");
      expect(verdictOf(qs, ["13"])).toMatchObject({ verdict: "wrong", marks: -0 });
    });
  }
});

it("negative marks stored with either sign cost the same", () => {
  expect(verdictOf([q("a", "SingleCorrect", ["B"], { negativeMarks: -1 })], ["C"]).marks).toBe(-1);
  expect(verdictOf([q("a", "SingleCorrect", ["B"], { negativeMarks: 1 })], ["C"]).marks).toBe(-1);
});

describe("bonus questions (step 7.5)", () => {
  const qs = [q("b", "SingleCorrect", ["B"], { isBonus: true })];
  it("answered, even wrong: correct, full marks", () => {
    expect(verdictOf(qs, ["C"])).toMatchObject({ verdict: "correct", marks: 4 });
  });
  it("not answered: full marks, still unattempted", () => {
    expect(verdictOf(qs, [])).toMatchObject({ verdict: "unattempted", marks: 4 });
  });
  it("out-of-syllabus is marked normally", () => {
    const r = evaluatePaper({ paperId: "p", exam: "JEE_MAIN", questions: [q("o", "SingleCorrect", ["B"], { isOutOfSyllabus: true } as any)], answers: [{ questionId: "o", userAnswer: ["C"] }] });
    expect(r.finalVerdict[0]).toMatchObject({ verdict: "wrong", marks: -1 });
  });
});

describe("report numbers", () => {
  const questions = [
    q("p1", "SingleCorrect", ["A"]),
    q("p2", "MultiCorrect", ["A", "C"], { negativeMarks: 2 }),
    q("p3", "Integer", ["5"], { negativeMarks: 0, chapterId: null, chapterName: null }),
    q("c1", "SingleCorrect", ["A"], { subjectName: "Chemistry", chapterId: "c2", chapterName: "Mole" }),
    q("m1", "SingleCorrect", ["A"], { subjectName: "Mathematics", chapterId: "c3", chapterName: "Limits", isBonus: true }),
  ];
  const r = evaluatePaper({
    paperId: "p", exam: "JEE_MAIN", paperDuration: 180, timeLeft: 10800 - 900, questions,
    answers: [
      { questionId: "p1", userAnswer: ["A"], timeSpent: 60.7, isVisited: true },
      { questionId: "p2", userAnswer: ["A"], timeSpent: 30 },
      { questionId: "p3", userAnswer: ["4"], timeSpent: -3 },
      { questionId: "c1", userAnswer: [], timeSpent: 10, isVisited: true },
      { questionId: "unknown", userAnswer: ["A"], timeSpent: 99 }, // not in the paper: ignored
    ],
  });

  it("subject totals", () => {
    expect(r.physics).toMatchObject({ totalQuestions: 3, attempt: 3, correct: 1, partial: 1, wrong: 1, positiveMarks: 4, partialMarks: 1, paritalMarks: 1, negativeMarks: 0, marks: 5, maxMarks: 12, timeTaken: 90, accuracy: 33.33 });
    expect(r.chemistry).toMatchObject({ totalQuestions: 1, attempt: 0, marks: 0, accuracy: 0, timeTaken: 10 });
    expect(r.math).toMatchObject({ totalQuestions: 1, attempt: 0, marks: 4, positiveMarks: 4 }); // unanswered bonus
  });
  it("overall: time = duration - time left, average over every question", () => {
    expect(r.overall).toMatchObject({ totalQuestions: 5, totalAttempted: 3, totalCorrect: 1, totalPartial: 1, overallAccuracy: 33.33, totalTimeTaken: 900, averageTimePerQuestion: 180, totalScore: 9, maxScore: 20 });
  });
  it("question types in a fixed order; chapters sorted; no-chapter questions left out", () => {
    expect(Object.keys(r.questionTypes)).toEqual(["SingleCorrect", "MultiCorrect", "Integer"]);
    expect(r.chapterWise.map((c) => c.chapterName)).toEqual(["Mole", "Limits", "Kinematics"]);
    expect(r.chapterWise.find((c) => c.chapterId === "c1")).toMatchObject({ totalQuestions: 2, attempt: 2, marks: 5 });
  });
  it("every question gets a verdict row, answers as strings", () => {
    expect(r.finalVerdict).toHaveLength(5);
    expect(r.finalVerdict.find((v) => v.questionId === "p3")).toMatchObject({ userAnswer: ["4"], timeSpent: 0 });
  });
  it("same input, same report (pure)", () => {
    const again = evaluatePaper({ paperId: "p", exam: "JEE_MAIN", paperDuration: 180, timeLeft: 9900, questions, answers: r.finalVerdict });
    expect(again.overall).toEqual(r.overall);
  });
});

describe("helpers", () => {
  it("elapsedSeconds: minutes or seconds, unknown when missing or negative", () => {
    expect(elapsedSeconds(180, 10000)).toBe(800);
    expect(elapsedSeconds(10800, 10000)).toBe(800);
    expect(elapsedSeconds(null, 100)).toBeNull();
    expect(elapsedSeconds(180, null)).toBeNull();
    expect(elapsedSeconds(1, 100)).toBeNull();
  });
  it("normaliseAnswer keeps strings and finite numbers only", () => {
    expect(normaliseAnswer(["A", 3, NaN, null, { x: 1 }])).toEqual(["A", "3"]);
    expect(normaliseAnswer("A")).toEqual([]);
  });
});
