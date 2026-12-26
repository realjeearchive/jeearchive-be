// Admin phase 1: the questions JSON check (U1) and paper details. No database.
import { describe, expect, it } from "vitest";
import { checkPaperJson, checkQuestion, KnownChapter, readBlocks } from "../../src/services/admin/paperJson";
import { fromCalendarDate, readNewPaper, readPaperChanges, toCalendarDate } from "../../src/services/admin/paperDetails";
import { AdminError } from "../../src/services/admin/errors";

const chapters = new Map<string, KnownChapter>([
  ["laws-of-motion", { id: "c1", name: "laws-of-motion", subject: "Physics" }],
  ["solutions", { id: "c2", name: "solutions", subject: "Chemistry" }],
  ["integrals", { id: "c3", name: "integrals", subject: "Mathematics" }],
]);
const opts = { chapters };

const opt = (identifier: string, content: string) => ({ identifier, content: `<p>${content}</p>` });
const mcq = (over: any = {}, en: any = {}) => ({
  subject: "Physics",
  chapter: "laws-of-motion",
  chapterGroup: "mechanics",
  type: "mcq",
  marks: 4,
  negMarks: -1,
  isBonus: false,
  isOutOfSyllabus: false,
  ...over,
  question: {
    en: {
      content: "<p>A block of mass $m$ is pulled with force $F$.</p>",
      options: [opt("A", "$F/m$"), opt("B", "$Fm$"), opt("C", "$m/F$"), opt("D", "$F+m$")],
      correct_options: ["A"],
      answer: null,
      explanation: "<p>$a=F/m$</p>",
      comprehension: null,
      ...en,
    },
  },
});
const integer = (over: any = {}, en: any = {}) =>
  mcq({ subject: "Mathematics", chapter: "integrals", type: "integer", negMarks: 0, ...over }, { content: "<p>Find $\\int_0^1 2x\\,dx$.</p>", options: [], correct_options: [], answer: "1", ...en });

const paper = (...blocks: [string, any[]][]) => ({ paperId: "x", data: { results: blocks.map(([_id, questions]) => ({ _id, questions })) } });
const one = (q: any, number = 1) => checkQuestion({ number, blockSubject: q.subject, raw: q }, opts);

describe("readBlocks", () => {
  it("accepts the Postman body, { data }, { results }, a bare array and a JSON string", () => {
    const blocks = [{ _id: "Physics", questions: [] }];
    expect(readBlocks({ paperId: "p", data: { results: blocks } })).toEqual(blocks);
    expect(readBlocks({ data: { results: blocks } })).toEqual(blocks);
    expect(readBlocks({ results: blocks })).toEqual(blocks);
    expect(readBlocks(blocks)).toEqual(blocks);
    expect(readBlocks(JSON.stringify({ results: blocks }))).toEqual(blocks);
  });

  it("explains broken input", () => {
    expect(checkPaperJson("{ nope", opts).errors[0]!.message).toMatch(/isn't valid JSON/);
    expect(checkPaperJson({ hello: 1 }, opts).errors[0]!.message).toMatch(/Expected/);
    expect(checkPaperJson({ results: [{ _id: "Physics" }] }, opts).errors[0]!.message).toMatch(/Physics\) has no "questions"/);
    expect(checkPaperJson({ results: [] }, opts).errors[0]!.message).toMatch(/no questions/);
  });
});

describe("checkPaperJson", () => {
  it("numbers questions across subjects in order and sums everything up", () => {
    const r = checkPaperJson(
      paper(
        ["Physics", [mcq(), mcq({ type: "mcqm" }, { correct_options: ["A", "C"] })]],
        ["Chemistry", [mcq({ subject: "Chemistry", chapter: "solutions" }, { content: "<p>Van't Hoff factor <img src='https://img.example/a.png'></p>" })]],
        ["Mathematics", [integer({ isBonus: true })]],
      ),
      opts,
    );
    expect(r.ok).toBe(true);
    expect(r.questions.map((q) => q.number)).toEqual([1, 2, 3, 4]);
    expect(r.summary).toMatchObject({
      total: 4,
      bySubject: { Physics: 2, Chemistry: 1, Mathematics: 1 },
      byType: { SingleCorrect: 2, MultiCorrect: 1, Integer: 1 },
      totalMarks: 16,
      images: 1,
      bonus: 1,
    });
    expect(r.questions[0]).toMatchObject({ chapterId: "c1", subject: "Physics", type: "SingleCorrect", preview: "A block of mass $m$ is pulled with force $F$." });
  });

  it("lists unknown chapters once, with every question that uses them, and blocks the upload", () => {
    const r = checkPaperJson(paper(["Physics", [mcq({ chapter: "Rotational Mechanics", chapterGroup: "Mechanics" }), mcq(), mcq({ chapter: "rotational mechanics" })]]), opts);
    expect(r.ok).toBe(false);
    expect(r.unknownChapters).toEqual([{ name: "Rotational Mechanics", subject: "Physics", group: "Mechanics", numbers: [1, 3] }]);
  });

  it("matches chapter names without case", () => {
    expect(one(mcq({ chapter: "Laws-Of-Motion" })).chapterId).toBe("c1");
  });

  it("warns about the same question pasted twice (what happened to Advanced 2025 Paper 2)", () => {
    const r = checkPaperJson(paper(["Physics", [mcq(), mcq({}, { content: "<p>Something else entirely here</p>" }), mcq()]]), opts);
    expect(r.warnings).toContainEqual({ number: 3, message: "Looks the same as Q1." });
    expect(r.ok).toBe(true);
  });

  it("counts questions without a solution", () => {
    expect(checkPaperJson(paper(["Physics", [mcq({}, { explanation: "" }), mcq({}, { content: "<p>Other question text</p>" })]]), opts).summary.withoutSolution).toBe(1);
  });
});

describe("checkQuestion: what blocks a question", () => {
  const errorsOf = (q: any) => one(q).errors.join(" | ");

  it("a clean question has no errors or warnings", () => {
    expect(one(mcq())).toMatchObject({ errors: [], warnings: [] });
    expect(one(integer())).toMatchObject({ errors: [], warnings: [], type: "Integer" });
  });

  it("subject, type and text", () => {
    expect(errorsOf(mcq({ subject: "Biology" }))).toMatch(/isn't Physics, Chemistry or Mathematics/);
    expect(one({ ...mcq({ subject: undefined }) }).subject).toBe(null);
    expect(checkQuestion({ number: 1, blockSubject: "Physics", raw: { ...mcq(), subject: undefined } }, opts).subject).toBe("Physics");
    expect(errorsOf(mcq({ type: "" }))).toMatch(/"type" is missing/);
    expect(errorsOf(mcq({}, { content: "<p> &nbsp; </p>" }))).toMatch(/question text is empty/);
    expect(one(mcq({}, { content: "<p><img src='https://x.example/q.png'></p>" })).errors).toEqual([]);
    expect(errorsOf({ subject: "Physics", type: "mcq", marks: 4, chapter: "laws-of-motion" })).toMatch(/"question.en" is missing/);
  });

  it("marks", () => {
    expect(errorsOf(mcq({ marks: 0 }))).toMatch(/"marks" must be a whole number above 0/);
    expect(errorsOf(mcq({ marks: 3.5 }))).toMatch(/"marks" must be a whole number above 0/);
    expect(errorsOf(mcq({ negMarks: "x" }))).toMatch(/"negMarks" must be a whole number/);
    expect(one(mcq({ negMarks: 1 })).errors).toEqual([]); // the sign doesn't matter
  });

  it("options and answers of choice questions", () => {
    expect(errorsOf(mcq({}, { options: [opt("A", "x")] }))).toMatch(/at least 2 options/);
    expect(errorsOf(mcq({}, { options: [opt("A", "1"), opt("B", "2"), opt("C", "3"), opt("D", "4"), opt("E", "5")] }))).toMatch(/Only 4 options/);
    expect(errorsOf(mcq({}, { options: [opt("A", "1"), opt("1", "2")] }))).toMatch(/Option 2 needs a letter A–D/);
    expect(errorsOf(mcq({}, { options: [opt("A", "1"), opt("A", "2")] }))).toMatch(/same letter/);
    expect(errorsOf(mcq({}, { options: [opt("A", "1"), { identifier: "B", content: "" }] }))).toMatch(/Option B is empty/);
    expect(errorsOf(mcq({}, { correct_options: [] }))).toMatch(/No correct option/);
    expect(errorsOf(mcq({}, { correct_options: ["A", "B"] }))).toMatch(/single-correct question has 2 correct options/);
    expect(errorsOf(mcq({}, { correct_options: ["E"] }))).toMatch(/"E" isn't one of the options \(A, B, C, D\)/);
    expect(errorsOf(mcq({}, { correct_options: ["a"] }))).toMatch(/"a" must be written "A"/);
    expect(one(mcq({ type: "mcqm" }, { correct_options: ["A", "D"] })).errors).toEqual([]);
  });

  it("integer answers must be numbers", () => {
    expect(errorsOf(integer({}, { answer: "" }))).toMatch(/No answer is given/);
    expect(errorsOf(integer({}, { answer: "seven" }))).toMatch(/"seven" isn't a number/);
    expect(one(integer({}, { answer: "2.5" })).errors).toEqual([]);
    expect(one(integer({}, { answer: null, correct_options: ["7"] })).errors).toEqual([]);
  });

  it("bonus questions may have no answer (warning only)", () => {
    const s = one(integer({ isBonus: true }, { answer: "" }));
    expect(s.errors).toEqual([]);
    expect(s.warnings[0]).toMatch(/bonus question/);
    expect(one(mcq({ isBonus: true }, { correct_options: [] })).errors).toEqual([]);
  });

  it("odd integer type names are allowed with a warning", () => {
    expect(one(integer({ type: "numerical" })).warnings).toEqual([]);
    expect(one(integer({ type: "sa" })).warnings).toEqual(['Type "sa" is saved as an integer question.']);
  });

  it("chapter must exist and match the subject", () => {
    expect(errorsOf(mcq({ chapter: "" }))).toMatch(/"chapter" is missing/);
    expect(one(mcq({ chapter: "unknown-one" }))).toMatchObject({ chapterId: null, errors: [] });
    expect(errorsOf(mcq({ chapter: "solutions" }))).toMatch(/"solutions" is a Chemistry chapter, but the question is Physics/);
  });

  it("images need a full address, in any field; data: images are fine", () => {
    const s = one(
      mcq(
        {},
        {
          content: "<p>See <img src='https://a.example/1.png'> and <img data-orsrc='/relative/2.png' src='x'></p>",
          options: [opt("A", "<img src='https://a.example/3.png'>"), opt("B", "b"), opt("C", "c"), opt("D", "d")],
          explanation: "<img src='data:image/png;base64,AAAA'>",
        },
      ),
    );
    expect(s.images).toBe(4);
    expect(s.errors).toEqual(["Image 2 has no full web address (/relative/2.png)."]);
  });

  it("passages turn the type into its comprehension form", () => {
    expect(one(mcq({}, { comprehension: "<p>Passage</p>" })).type).toBe("ComprehensionSingleCorrect");
    expect(one(integer({}, { comprehension: "<p>Passage</p>" })).type).toBe("ComprehensionInteger");
  });
});

describe("paper details", () => {
  it("works out year, month, weekday and day of month from one date", () => {
    expect(fromCalendarDate("2026-05-17")).toEqual({ year: 2026, month: "May", day: "Sunday", date: "17" });
    expect(fromCalendarDate("2025-01-02")).toEqual({ year: 2025, month: "January", day: "Thursday", date: "2" });
  });

  it("refuses dates that don't exist", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "17-05-2026", "", 20260517, "1999-01-01"]) {
      expect(() => fromCalendarDate(bad)).toThrow(AdminError);
    }
  });

  it("gives the calendar date back for the edit form", () => {
    expect(toCalendarDate({ year: 2026, month: "May", date: "17" })).toBe("2026-05-17");
    expect(toCalendarDate({ year: null, month: "May", date: "17" })).toBe(null);
  });

  it("new paper: defaults and checks", () => {
    expect(readNewPaper({ exam: "JEE_MAIN", date: "2026-01-21", session: "Session_1", shift: "Morning" })).toEqual({
      exam: "JEE_MAIN",
      year: 2026,
      month: "January",
      day: "Wednesday",
      date: "21",
      session: "Session_1",
      shift: "Morning",
      mode: "online",
      totalDuration: 180,
    });
    expect(() => readNewPaper({ exam: "NEET", date: "2026-01-21", session: "Session_1", shift: "Morning" })).toThrow(/Exam must be one of/);
    expect(() => readNewPaper({ exam: "JEE_MAIN", date: "2026-01-21", session: "Session_1", shift: "Morning", totalDuration: 0 })).toThrow(/Duration/);
  });

  it("edit: only the fields given; nothing given is an error", () => {
    expect(readPaperChanges({ shift: "Evening" })).toEqual({ shift: "Evening" });
    expect(readPaperChanges({ date: "2026-04-02" })).toEqual({ year: 2026, month: "April", day: "Thursday", date: "2" });
    expect(() => readPaperChanges({})).toThrow(/Nothing to change/);
  });
});
