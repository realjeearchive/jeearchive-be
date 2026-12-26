// Admin panel phase 3 over HTTP: finding students (name, email, phone,
// filters, last seen), one student's page, sign out everywhere, mark the
// email verified, and the Overview numbers (India days, 5-minute cache,
// what needs the admin always fresh).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { refreshSessionService } from "../../src/services/refreshSessionService";
import { istDate } from "../../src/utils/istDay";
import { generateAccessToken } from "../../src/utils/jwtToken";
import { accessToken, start, stop, waitFor, type Proc } from "../helpers/api";
import { seedPaper, seedStudent, tag } from "../helpers/seed";

const db: any = database;
const API_PORT = 45_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${API_PORT}`;
let api: Proc | undefined;
let admin: string;
let devId: string;

beforeAll(async () => {
  api = start("server.ts", { PORT: String(API_PORT) });
  await waitFor("api health", async () => (await fetch(`${BASE}/health`).catch(() => null))?.status === 200, 90_000);
}, 120_000);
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
  return { status: res.status, message: json?.message as string, data: json?.data };
}
const audit = (action: string, target: string) =>
  waitFor(`audit ${action}`, async () => (await db.adminAudit.findFirst({ where: { userId: devId, action, target } })) ?? undefined, 10_000);

/** A verified student with a phone and a finished sign-up. */
async function student(opts: { stage?: number } = {}) {
  const t = tag();
  const s = await seedStudent(db, t);
  const phone = BigInt(9_000_000_000 + Math.floor(Math.random() * 999_999_999));
  await db.user.update({ where: { id: s.userId }, data: { name: `Riya ${t}` } });
  await db.studentProfile.update({ where: { id: s.studentId }, data: { phone, phone_country_code: "+91", stage: opts.stage ?? 3, class: "class_12" } });
  return { ...s, t, phone, email: `s-${t}@example.test`, name: `Riya ${t}` };
}

describe("finding students", () => {
  it("by email, name or phone (as typed), with last seen; admin accounts are not students", async () => {
    const s = await student();
    await refreshSessionService.issue(s.userId, false, "test");
    await db.user.create({ data: { id: `d2-${s.t}`, name: s.name, email: `dev2-${s.t}@example.test`, password: "x", is_verified: true, type: "Developer" } });

    const byEmail = await call("GET", `/students?q=${encodeURIComponent(s.email)}`);
    expect(byEmail.status).toBe(200);
    expect(byEmail.data.total).toBe(1);
    expect(byEmail.data.students[0]).toMatchObject({ id: s.userId, studentId: s.studentId, verified: true, stage: 3, class: "class_12" });
    expect(byEmail.data.students[0].lastSeen).not.toBeNull();

    expect((await call("GET", `/students?q=${encodeURIComponent(s.name)}`)).data.students.map((x: any) => x.id)).toEqual([s.userId]);
    const digits = String(s.phone);
    const typed = `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
    expect((await call("GET", `/students?q=${encodeURIComponent(typed)}`)).data.students.map((x: any) => x.id)).toEqual([s.userId]);
  });

  it("filters: email not verified, sign-up not finished, finished", async () => {
    const done = await student();
    const halfway = await student({ stage: 1 });
    const t = tag();
    await db.user.create({ data: { id: `u-${t}`, name: `Riya ${t}`, email: `unv-${t}@example.test`, password: "x", is_verified: false } });
    const ids = async (q: string, filter: string) => (await call("GET", `/students?q=${encodeURIComponent(q)}&filter=${filter}`)).data.students.map((x: any) => x.id);

    expect(await ids(done.name, "done")).toEqual([done.userId]);
    expect(await ids(done.name, "onboarding")).toEqual([]);
    expect(await ids(halfway.name, "onboarding")).toEqual([halfway.userId]);
    expect(await ids(`Riya ${t}`, "unverified")).toEqual([`u-${t}`]);
    expect(await ids(`Riya ${t}`, "done")).toEqual([]);
  });

  it("pages of 50, newest first", async () => {
    const r = await call("GET", "/students?page=0");
    expect(r.data.pageSize).toBe(50);
    expect(r.data.students.length).toBeLessThanOrEqual(50);
    const joined = r.data.students.map((x: any) => new Date(x.joined).getTime());
    expect([...joined].sort((a, b) => b - a)).toEqual(joined);
  });
});

describe("one student", () => {
  it("profile, tests with scores, practice days and messages; opened by user or student id", async () => {
    const s = await student();
    const { paperId } = await seedPaper(db, s.t, 1);
    const test = await db.testStatus.create({ data: { studentId: s.studentId, paperId, status: "COMPLETED", timeLeft: 0, isAnalyzed: true } });
    await db.testAttemptSummary.create({ data: { testStatusId: test.id, studentId: s.studentId, totalScore: 120, maxScore: 300, percentage: 40, accuracy: 60, timeTaken: 3600 } });
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    await db.dailyActivityLog.create({ data: { studentId: s.studentId, date: today, questionsSolved: 12, questionsCorrect: 9, timeSpent: 600 } });
    await db.supportMessage.create({ data: { studentId: s.studentId, type: "TechnicalGlitch", subject: "Bug", content: "The timer froze." } });
    await refreshSessionService.issue(s.userId, true, "test");

    const r = await call("GET", `/students/${s.userId}`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ id: s.userId, studentId: s.studentId, name: s.name, verified: true, devices: 1 });
    expect(r.data.profile).toMatchObject({ class: "class_12", stage: 3, phone: `+91 ${s.phone}` });
    expect(r.data.tests[0]).toMatchObject({ id: test.id, status: "COMPLETED", paper: { id: paperId }, result: { totalScore: 120, maxScore: 300, percentage: 40 } });
    expect(r.data.activity).toEqual([{ day: today.toISOString().slice(0, 10), questions: 12, correct: 9, time: 600 }]);
    expect(r.data.support[0]).toMatchObject({ type: "TechnicalGlitch", status: "Open", preview: "The timer froze." });
    expect(JSON.stringify(r.data)).not.toMatch(/password/);

    expect((await call("GET", `/students/${s.studentId}`)).data.id).toBe(s.userId);
    expect((await call("GET", `/students/${devId}`)).status).toBe(404);
    expect((await call("GET", "/students/nobody")).status).toBe(404);
  });

  it("an account whose email code was never entered has no profile yet", async () => {
    const t = tag();
    await db.user.create({ data: { id: `u-${t}`, name: "New", email: `new-${t}@example.test`, password: "x", is_verified: false } });
    const r = await call("GET", `/students/u-${t}`);
    expect(r.data).toMatchObject({ verified: false, studentId: null, profile: null, tests: [], activity: [] });
  });
});

describe("actions", () => {
  it("sign out everywhere ends every session, and is audited", async () => {
    const s = await student();
    await refreshSessionService.issue(s.userId, false, "phone");
    await refreshSessionService.issue(s.userId, true, "laptop");
    const r = await call("POST", `/students/${s.studentId}/sign-out`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ id: s.userId, devices: 2 });
    expect(await db.refreshSession.count({ where: { userId: s.userId, revoked_at: null } })).toBe(0);
    expect((await audit("POST /api/admin/students/:id/sign-out", s.userId)).details).toMatchObject({ email: s.email, devices: 2 });
  });

  it("mark verified makes the profile like the email code would; twice is refused", async () => {
    const t = tag();
    await db.user.create({ data: { id: `u-${t}`, name: "New", email: `new-${t}@example.test`, password: "x", is_verified: false } });
    const r = await call("POST", `/students/u-${t}/verify`);
    expect(r.status).toBe(200);
    const profile = await db.studentProfile.findUnique({ where: { user_id: `u-${t}` } });
    expect(r.data).toMatchObject({ id: `u-${t}`, studentId: profile.id });
    expect((await db.user.findUnique({ where: { id: `u-${t}` } })).is_verified).toBe(true);
    expect((await call("POST", `/students/u-${t}/verify`)).status).toBe(409);
    await audit("POST /api/admin/students/:id/verify", `u-${t}`);
  });

  it("a student's own sign-in can't use these routes", async () => {
    const s = await student();
    const own = accessToken(s.userId, s.studentId);
    expect((await call("GET", "/students", undefined, own)).status).toBe(403);
  });
});

describe("overview", () => {
  it("counts new students and tests by India day; numbers are kept 5 minutes, what needs you is fresh", async () => {
    const before = (await call("GET", "/overview?range=7")).data;
    expect(before.range).toBe(7);
    expect(before.daily).toHaveLength(7);
    expect(before.daily.at(-1).day).toBe(istDate(new Date()));

    const s = await student();
    await refreshSessionService.issue(s.userId, false, "test");
    const { paperId } = await seedPaper(db, s.t, 1);
    await db.testStatus.create({ data: { studentId: s.studentId, paperId, timeLeft: 100 } });
    await db.papers.update({ where: { id: paperId }, data: { status: "Draft" } });
    await db.supportMessage.create({ data: { studentId: s.studentId, type: "Review", subject: "Review", content: "Nice site" } });

    // A range not asked for yet is counted now.
    const month = (await call("GET", "/overview?range=30")).data;
    expect(month.daily).toHaveLength(30);
    expect(month.students.new).toBeGreaterThanOrEqual(before.students.new + 1);
    expect(month.daily.at(-1).signups).toBeGreaterThanOrEqual(before.daily.at(-1).signups + 1);
    expect(month.daily.at(-1).tests).toBeGreaterThanOrEqual(before.daily.at(-1).tests + 1);
    expect(month.used.today).toBeGreaterThanOrEqual(1);

    // The 7-day numbers come from the cache; open messages and drafts don't.
    const again = (await call("GET", "/overview?range=7")).data;
    expect(again.students).toEqual(before.students);
    expect(again.attention.support.open).toBeGreaterThanOrEqual(before.attention.support.open + 1);
    expect(again.attention.drafts.map((d: any) => d.id)).toContain(paperId);
    expect(again.attention.email).toMatchObject({ sentToday: expect.any(Number), perDay: expect.any(Number) });

    expect((await call("GET", "/overview?range=999")).data.range).toBe(7);
  });
});
