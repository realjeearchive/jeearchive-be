// Admin panel phase 1 over HTTP: papers (Draft → Published), the JSON check,
// batch save by number, recounted totals, failed images, what students can
// see, and chapters (create, rename, merge). Images that succeed need
// Backblaze, so here every image fails on purpose (an address nothing
// listens on) to check that the failure is reported, not skipped.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { generateAccessToken } from "../../src/utils/jwtToken";
import { accessToken, client, Proc, start, stop, waitFor } from "../helpers/api";
import { seedStudent, tag } from "../helpers/seed";

const db: any = database;
const API_PORT = 43_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${API_PORT}`;
let api: Proc | undefined;
let admin: string;
let devId: string;

beforeAll(async () => {
  // Papers here use years 2031+ (no real paper has them); clear the ones an
  // earlier run left in the test database so dates can repeat.
  await db.papers.deleteMany({ where: { year: { gte: 2031 } } });
  api = start("server.ts", { PORT: String(API_PORT) });
  await waitFor("api health", async () => (await fetch(`${BASE}/health`).catch(() => null))?.status === 200, 90_000);
}, 120_000);
// A new Developer per test: the admin rate limit is per Developer
// (60 at once), and one test file sends more than a real session would.
beforeEach(async () => {
  const t = tag();
  const dev = await db.user.create({ data: { id: `d-${t}`, name: "Dev", email: `dev-${t}@example.test`, password: "x", is_verified: true, type: "Developer" } });
  devId = dev.id;
  admin = generateAccessToken({ id: dev.id, email: dev.email, name: dev.name, type: "Developer", mfa: true } as any);
});
afterAll(async () => {
  await stop(api);
  await database.$disconnect();
});

async function call(method: string, path: string, body?: unknown, token = admin) {
  const res = await fetch(`${BASE}/api/admin${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, message: json?.message as string, data: json?.data, errors: json?.errors };
}

// Every test gets its own chapters (names are unique across the DB).
async function chaptersFor(t: string) {
  const phy = await call("POST", "/chapters", { name: `Kinematics ${t}`, subject: "Physics", group: "Mechanics", class: 11, chapterNumber: 3 });
  const math = await call("POST", "/chapters", { name: `Integrals ${t}`, subject: "Mathematics", group: "Calculus", class: 12 });
  expect(phy.status).toBe(201);
  expect(math.status).toBe(201);
  return { phy: phy.data, math: math.data };
}

const opt = (identifier: string, content: string) => ({ identifier, content: `<p>${content}</p>` });
const mcq = (chapter: string, text: string, over: any = {}) => ({
  subject: "Physics",
  chapter,
  chapterGroup: "Mechanics",
  type: "mcq",
  marks: 4,
  negMarks: -1,
  isBonus: false,
  isOutOfSyllabus: false,
  question: { en: { content: `<p>${text}</p>`, options: [opt("A", "1"), opt("B", "2"), opt("C", "3"), opt("D", "4")], correct_options: ["B"], answer: null, explanation: "<p>Because.</p>", comprehension: null } },
  ...over,
});
const integer = (chapter: string, text: string, answer = "7") => ({
  subject: "Mathematics",
  chapter,
  chapterGroup: "Calculus",
  type: "integer",
  marks: 4,
  negMarks: 0,
  question: { en: { content: `<p>${text}</p>`, options: [], correct_options: [], answer, explanation: "<p>Work.</p>", comprehension: null } },
});

async function newPaper(date: string, shift = "Morning") {
  const r = await call("POST", "/papers", { exam: "JEE_MAIN", date, session: "Session_1", shift });
  expect(r.status).toBe(201);
  return r.data;
}

describe("papers", () => {
  it("create: a Draft, with weekday/month/day worked out; the same paper twice is refused", async () => {
    const p = await newPaper("2031-01-21");
    expect(p).toMatchObject({ status: "Draft", exam: "JEE_MAIN", year: 2031, month: "January", day: "Tuesday", date: "21", calendarDate: "2031-01-21", totalQuestions: 0, totalMarks: 0 });
    const again = await call("POST", "/papers", { exam: "JEE_MAIN", date: "2031-01-21", session: "Session_1", shift: "Morning" });
    expect(again.status).toBe(409);
    expect(again.errors).toMatchObject({ code: "DUPLICATE", paperId: p.id });
    expect((await call("POST", "/papers", { exam: "JEE_MAIN", date: "2031-02-30", session: "Session_1", shift: "Morning" })).message).toMatch(/real date/);
  });

  it("edit details (U10)", async () => {
    const p = await newPaper("2031-01-22");
    const r = await call("PATCH", `/papers/${p.id}`, { date: "2031-01-23", shift: "Evening", totalDuration: 200 });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ date: "23", day: "Thursday", shift: "Evening", totalDuration: 200 });
    expect((await call("PATCH", `/papers/${p.id}`, {})).status).toBe(400);
  });

  it("validate is a dry run: report, nothing saved", async () => {
    const t = tag();
    const { phy } = await chaptersFor(t);
    const before = await db.questions.count();
    const r = await call("POST", "/papers/validate", {
      paperId: "anything",
      data: { results: [{ _id: "Physics", questions: [mcq(phy.name, "Q one"), mcq("Not A Chapter", "Q two"), mcq(phy.name, "Q three", { marks: 0 })] }] },
    });
    expect(r.status).toBe(200);
    expect(r.data.ok).toBe(false);
    expect(r.data.summary.total).toBe(3);
    expect(r.data.unknownChapters).toEqual([{ name: "Not A Chapter", subject: "Physics", group: "Mechanics", numbers: [2] }]);
    expect(r.data.questions[2].errors[0]).toMatch(/"marks"/);
    expect(await db.questions.count()).toBe(before);
    // A dry run isn't a change: not in the audit log.
    expect(await db.adminAudit.count({ where: { userId: devId, action: "POST /api/admin/papers/validate" } })).toBe(0);
  });

  it("batch save by number: totals recounted, a retry replaces, a bad image fails its question with the reason", async () => {
    const t = tag();
    const { phy, math } = await chaptersFor(t);
    const p = await newPaper("2031-01-24");

    const r1 = await call("POST", `/papers/${p.id}/questions/batch`, {
      questions: [
        { number: 1, question: mcq(phy.name, "Q one") },
        { number: 2, question: mcq(phy.name, "Q two <img src='http://127.0.0.1:9/q2.png'>") },
        { number: 3, question: integer(math.name, "Q three") },
        { number: 4, question: mcq("Not A Chapter", "Q four") },
        { number: 5, question: mcq(phy.name, "Q five", { marks: 0 }) },
      ],
    });
    expect(r1.status).toBe(200);
    const byNumber = Object.fromEntries(r1.data.results.map((x: any) => [x.number, x]));
    expect(byNumber[1].ok).toBe(true);
    expect(byNumber[3].ok).toBe(true);
    expect(byNumber[2]).toMatchObject({ ok: false });
    expect(byNumber[2].error).toMatch(/^Image 1 in the question failed: download failed/);
    expect(byNumber[4].error).toMatch(/Chapter "Not A Chapter" doesn't exist/);
    expect(byNumber[5].error).toMatch(/"marks"/);
    // U3: totals are what was saved (2 questions × 4), not what was tried.
    expect(r1.data.totals).toEqual({ totalQuestions: 2, totalMarks: 8 });

    // U7/U8: sending Q1 again (fixed text) replaces it; numbers stay unique.
    const r2 = await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "Q one, fixed") }, { number: 2, question: mcq(phy.name, "Q two, no image") }] });
    expect(r2.data.results.every((x: any) => x.ok)).toBe(true);
    expect(r2.data.totals).toEqual({ totalQuestions: 3, totalMarks: 12 });
    const rows = await db.questions.findMany({ where: { paperId: p.id }, orderBy: { questionNumber: "asc" }, include: { options: true, solution: true } });
    expect(rows.map((q: any) => q.questionNumber)).toEqual([1, 2, 3]);
    expect(rows[0].content).toContain("Q one, fixed");
    expect(rows[0].chapterId).toBe(phy.id);
    expect(rows[0].correctAnswer).toEqual(["B"]);
    expect(rows[0].options.optionBtext).toBe("<p>2</p>");
    expect(rows[2]).toMatchObject({ type: "Integer", class: 12, correctAnswer: ["7"] });
    // U5: no chapter was created for the unknown name.
    expect(await db.chapters.count({ where: { name: "Not A Chapter" } })).toBe(0);

    // The detail has everything the preview needs.
    const detail = await call("GET", `/papers/${p.id}`);
    expect(detail.data.questions).toHaveLength(3);
    expect(detail.data.questions[0]).toMatchObject({ number: 1, subject: "Physics", chapter: phy.name, correctAnswer: ["B"], solution: "<p>Because.</p>" });
    expect(detail.data.questions[0].options.map((o: any) => o.identifier)).toEqual(["A", "B", "C", "D"]);
    expect(detail.data.bySubject).toEqual({ Physics: 2, Mathematics: 1 });

    // Batch rules.
    expect((await call("POST", `/papers/${p.id}/questions/batch`, { questions: Array.from({ length: 11 }, (_, i) => ({ number: i + 1, question: {} })) })).status).toBe(400);
    expect((await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: {} }, { number: 1, question: {} }] })).message).toMatch(/same number/);

    // The audit log keeps numbers and totals, not the questions.
    const audit = await db.adminAudit.findFirst({ where: { userId: devId, target: p.id, action: "POST /api/admin/papers/:id/questions/batch" }, orderBy: { created_at: "asc" } });
    expect(audit.details).toEqual({ saved: [1, 3], failed: [2, 4, 5], totals: { totalQuestions: 2, totalMarks: 8 } });
    expect(JSON.stringify(audit)).not.toContain("Q one");
  });

  it("students: a Draft is invisible and can't be started; after Publish it is there", async () => {
    const t = tag();
    const { phy } = await chaptersFor(t);
    const p = await newPaper("2032-01-21");
    const { userId, studentId } = await seedStudent(db, t);
    const student = client(BASE, accessToken(userId, studentId));

    expect((await call("POST", `/papers/${p.id}/status`, { status: "Published" })).status).toBe(409); // no questions yet
    await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "Visible?") }] });

    const list = async () => ((await student.get("/api/paper/get?year=2032")).data ?? []).map((x: any) => x.id);
    const practice = async () => (await student.get(`/api/chapterWise/${encodeURIComponent(phy.name)}/info`)).data?.stats?.totalQuestions;
    expect(await list()).not.toContain(p.id);
    expect((await student.post("/api/testStatus/create", { paperId: p.id })).status).toBe(404);
    expect((await student.get(`/api/question/paperQuestions/${p.id}`)).status).toBe(404);
    expect(await practice()).toBe(0);

    const pub = await call("POST", `/papers/${p.id}/status`, { status: "Published" });
    expect(pub.data).toMatchObject({ status: "Published", previous: "Draft" });
    expect(await list()).toContain(p.id);
    expect(await practice()).toBe(1);
    expect((await student.post("/api/testStatus/create", { paperId: p.id })).status).toBe(200);

    // Hidden: gone again from the list.
    await call("POST", `/papers/${p.id}/status`, { status: "Hidden" });
    expect(await list()).not.toContain(p.id);
  });

  it("once attempted, questions are locked and delete needs force", async () => {
    const t = tag();
    const { phy } = await chaptersFor(t);
    const p = await newPaper("2033-01-21");
    await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "Locked") }, { number: 2, question: mcq(phy.name, "Also") }] });
    const q2 = await db.questions.findFirst({ where: { paperId: p.id, questionNumber: 2 } });

    // Before any attempt: delete one question → totals recounted (U4).
    const del = await call("DELETE", `/questions/${q2.id}`);
    expect(del.data.totals).toEqual({ totalQuestions: 1, totalMarks: 4 });

    const { studentId } = await seedStudent(db, t);
    await db.testStatus.create({ data: { studentId, paperId: p.id, timeLeft: 100 } });

    const locked = await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "Change") }] });
    expect(locked.status).toBe(409);
    expect(locked.errors.code).toBe("ATTEMPTED");
    expect((await call("POST", `/papers/${p.id}/questions/clear`)).status).toBe(409);

    const noForce = await call("DELETE", `/papers/${p.id}`);
    expect(noForce.status).toBe(409);
    expect(noForce.errors).toMatchObject({ code: "ATTEMPTED", attempts: 1 });
    const forced = await call("DELETE", `/papers/${p.id}?force=true`);
    expect(forced.data).toEqual({ id: p.id, deletedAttempts: 1 });
    expect(await db.papers.count({ where: { id: p.id } })).toBe(0);
  });

  it("clear questions before a full re-upload", async () => {
    const t = tag();
    const { phy } = await chaptersFor(t);
    const p = await newPaper("2033-02-21");
    await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "One") }] });
    const r = await call("POST", `/papers/${p.id}/questions/clear`);
    expect(r.data).toEqual({ deleted: 1, totals: { totalQuestions: 0, totalMarks: 0 } });
  });

  it("list shows status, per-subject counts and attempts; filters work", async () => {
    const t = tag();
    const { phy, math } = await chaptersFor(t);
    const p = await newPaper("2034-01-21");
    await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "P") }, { number: 2, question: integer(math.name, "M") }] });
    const r = await call("GET", "/papers?year=2034&status=Draft&exam=JEE_MAIN");
    const row = r.data.find((x: any) => x.id === p.id);
    expect(row).toMatchObject({ status: "Draft", bySubject: { Physics: 1, Mathematics: 1 }, attempts: 0, totalQuestions: 2, totalMarks: 8 });
    expect((await call("GET", "/papers?status=Nope")).status).toBe(400);
  });

  it("a student or a token without the 2-step code can't use any of it", async () => {
    const t = tag();
    const { userId, studentId } = await seedStudent(db, t);
    expect((await call("GET", "/papers", undefined, accessToken(userId, studentId))).status).toBe(403);
    const noMfa = generateAccessToken({ id: devId, email: "x", name: "x", type: "Developer" } as any);
    expect((await call("GET", "/papers", undefined, noMfa)).errors.code).toBe("MFA_REQUIRED");
  });
});

describe("chapters", () => {
  it("create, list with counts, refuse a duplicate name in any case", async () => {
    const t = tag();
    const { phy } = await chaptersFor(t);
    expect(phy).toMatchObject({ name: `Kinematics ${t}`, subject: "Physics", group: "Mechanics", class: 11, chapterNumber: 3, isJeeMain: true, isJeeAdvanced: true, questions: 0 });
    const dup = await call("POST", "/chapters", { name: `KINEMATICS ${t}`, subject: "Physics", group: "Mechanics", class: 11 });
    expect(dup.status).toBe(409);
    expect((await call("POST", "/chapters", { name: "x", subject: "Physics", group: "Mechanics", class: 11 })).status).toBe(400);
    expect((await call("POST", "/chapters", { name: "Valid name", subject: "Physics", group: "Mechanics", class: 9 })).message).toMatch(/Class must be 11 or 12/);
    const list = await call("GET", "/chapters?subject=Physics");
    expect(list.data.find((c: any) => c.id === phy.id)).toBeTruthy();
    expect(list.data.every((c: any) => c.subject === "Physics")).toBe(true);
  });

  it("rename and change class (questions follow the class)", async () => {
    const t = tag();
    const { phy } = await chaptersFor(t);
    const p = await newPaper("2035-01-21");
    await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(phy.name, "Q") }] });
    const r = await call("PATCH", `/chapters/${phy.id}`, { name: `Motion in a line ${t}`, class: 12 });
    expect(r.data).toMatchObject({ name: `Motion in a line ${t}`, class: 12, questions: 1 });
    expect((await db.questions.findFirst({ where: { paperId: p.id } })).class).toBe(12);
    // A chapter with questions can't change subject.
    expect((await call("PATCH", `/chapters/${phy.id}`, { subject: "Chemistry" })).status).toBe(409);
  });

  it("merge moves the questions and deletes the old chapter; subjects must match", async () => {
    const t = tag();
    const { phy, math } = await chaptersFor(t);
    const junk = (await call("POST", "/chapters", { name: `kinematic typo ${t}`, subject: "Physics", group: "Mechanics", class: 11 })).data;
    const p = await newPaper("2036-01-21");
    await call("POST", `/papers/${p.id}/questions/batch`, { questions: [{ number: 1, question: mcq(junk.name, "Typo chapter Q") }, { number: 2, question: mcq(phy.name, "Right chapter Q") }] });

    expect((await call("POST", `/chapters/${junk.id}/merge`, { into: math.id })).errors.code).toBe("SUBJECT_MISMATCH");
    expect((await call("POST", `/chapters/${junk.id}/merge`, { into: junk.id })).status).toBe(400);

    const r = await call("POST", `/chapters/${junk.id}/merge`, { into: phy.id });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ movedQuestions: 1, into: { id: phy.id, questions: 2 } });
    expect(await db.chapters.count({ where: { id: junk.id } })).toBe(0);
    expect(await db.questions.count({ where: { paperId: p.id, chapterId: phy.id } })).toBe(2);
  });
});

describe("the old upload routes", () => {
  it("are switched off: 410 even for a whole paper, nothing saved, no chapter made", async () => {
    const t = tag();
    const big = "x".repeat(3 * 1024 * 1024); // bigger than the normal 1 MB limit
    const paperJson = { paperId: "nope", data: { results: [{ _id: "Physics", questions: [{ chapter: `Typo chapter ${t}`, filler: big }] }] } };
    for (const path of ["/api/question/uploadingPaper", "/api/question/create"]) {
      const res = await fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
        body: JSON.stringify(paperJson),
      });
      expect(res.status).toBe(410);
      expect((await res.json()).message).toMatch(/switched off.*admin panel/);
    }
    expect(await db.chapters.count({ where: { name: `Typo chapter ${t}` } })).toBe(0);

    // Students still get 403, as before.
    const s = await seedStudent(db, t);
    const res = await fetch(`${BASE}/api/question/uploadingPaper`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken(s.userId, s.studentId)}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });
});
