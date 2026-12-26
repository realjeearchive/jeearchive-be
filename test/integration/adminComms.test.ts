// Admin panel phase 2 over HTTP: notifications (one student, everyone,
// seen counts, delete, email preview), the support inbox (Open/Resolved,
// replies to the student's bell) and the banner (a new message gets a new
// id; students get it only inside its time window).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { broadcastEmailRecipients } from "../../src/services/broadcastService";
import { generateAccessToken } from "../../src/utils/jwtToken";
import { accessToken, client, Proc, start, stop, waitFor } from "../helpers/api";
import { seedStudent, tag } from "../helpers/seed";

const db: any = database;
const API_PORT = 44_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${API_PORT}`;
let api: Proc | undefined;
let admin: string;
let devId: string;

beforeAll(async () => {
  api = start("server.ts", { PORT: String(API_PORT) });
  await waitFor("api health", async () => (await fetch(`${BASE}/health`).catch(() => null))?.status === 200, 90_000);
}, 120_000);
// A new Developer per test (the admin rate limit is per Developer).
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

async function student() {
  const t = tag();
  const s = await seedStudent(db, t);
  const api = client(BASE, accessToken(s.userId, s.studentId));
  const bell = async () => (await api.get("/api/notification/getNotification?limit=50")).data as any[];
  return { ...s, t, email: `s-${t}@example.test`, api, bell };
}

const audits = (action: string) => db.adminAudit.findMany({ where: { userId: devId, action }, orderBy: { created_at: "desc" } });

describe("notifications", () => {
  it("to one student: by email, in their bell, seen once opened, and removed", async () => {
    const s = await student();
    const sent = await call("POST", "/notifications", { audience: "student", email: s.email, subject: `Hello ${s.t}`, content: "Your mock is ready.", link: "/dashboard", sendEmail: false });
    expect(sent.status).toBe(201);
    expect(sent.data).toMatchObject({ kind: "student", studentId: s.studentId, sendEmail: false });
    const id = sent.data.id;

    const inBell = (await s.bell()).find((n) => n.id === id);
    expect(inBell).toMatchObject({ subject: `Hello ${s.t}`, link: "/dashboard", isRead: false });

    let detail = await call("GET", `/notifications/${id}`);
    expect(detail.data).toMatchObject({ kind: "student", content: "Your mock is ready.", student: { studentId: s.studentId, email: s.email }, reach: { students: 1, seen: 0 }, email: null });

    expect((await s.api.post("/api/notification/markRead", { ids: [id] })).status).toBe(200);
    detail = await call("GET", `/notifications/${id}`);
    expect(detail.data.reach).toMatchObject({ students: 1, seen: 1 });
    expect(detail.data.reach.seenAt).toBeTruthy();

    const list = await call("GET", "/notifications");
    expect(list.data.items.find((n: any) => n.id === id)).toMatchObject({ kind: "student", reach: { seen: 1 }, student: { email: s.email } });
    expect(list.data.email).toMatchObject({ perDay: expect.any(Number), perMinute: expect.any(Number) });

    const removed = await call("DELETE", `/notifications/${id}`);
    expect(removed.data).toMatchObject({ kind: "student", subject: `Hello ${s.t}` });
    expect((await s.bell()).some((n) => n.id === id)).toBe(false);
    expect((await call("GET", `/notifications/${id}`)).status).toBe(404);

    const [row] = await audits("POST /api/admin/notifications");
    expect(row.details).toMatchObject({ audience: "student", studentId: s.studentId, subject: `Hello ${s.t}`, email: false });
  });

  it("refuses: no audience, an unknown student, a link to another site", async () => {
    const s = await student();
    expect((await call("POST", "/notifications", { subject: "x", content: "y" })).message).toMatch(/one student or everyone/);
    const unknown = await call("POST", "/notifications", { audience: "student", email: `nobody-${s.t}@example.test`, subject: "x", content: "y" });
    expect(unknown.status).toBe(404);
    const outside = await call("POST", "/notifications", { audience: "student", email: s.email, subject: "x", content: "y", link: "https://evil.example" });
    expect(outside.status).toBe(400);
    expect(outside.message).toMatch(/path on this site/);
  });

  it("to everyone: everyone who had joined, seen through 'mark all read'; removing it stops its emails", async () => {
    const s = await student();
    const sent = await call("POST", "/notifications", { audience: "everyone", subject: `News ${s.t}`, content: "New papers added.", sendEmail: true });
    expect(sent.status).toBe(201);
    expect(sent.data).toMatchObject({ kind: "everyone", sendEmail: true });
    const id = sent.data.id;
    const created = (await db.broadcastNotification.findUnique({ where: { id } })).created_at;

    let detail = await call("GET", `/notifications/${id}`);
    expect(detail.data.reach.students).toBe(await db.studentProfile.count({ where: { user: { created_at: { lte: created } } } }));
    expect(detail.data).toMatchObject({ createdBy: "Dev", email: { done: false, sent: 0, failed: 0 } });
    const seenBefore = detail.data.reach.seen;

    expect((await s.api.post("/api/notification/markAllRead", {})).status).toBe(200);
    detail = await call("GET", `/notifications/${id}`);
    expect(detail.data.reach.seen).toBe(seenBefore + 1);

    const removed = await call("DELETE", `/notifications/${id}`);
    expect(removed.data).toMatchObject({ kind: "everyone", stoppedEmails: true, emailsSent: 0 });
    expect(await db.broadcastNotification.count({ where: { id } })).toBe(0);
    expect((await s.bell()).some((n) => n.id === id)).toBe(false);
  });

  it("announcement emails go to verified students who had joined, not admins or later sign-ups", async () => {
    const sentAt = new Date();
    const before = await student();
    const later = await student();
    const unverified = await student();
    await db.user.update({ where: { id: later.userId }, data: { created_at: new Date(sentAt.getTime() + 60_000) } });
    await db.user.update({ where: { id: unverified.userId }, data: { is_verified: false } });
    await db.user.update({ where: { id: before.userId }, data: { created_at: new Date(sentAt.getTime() - 60_000) } });
    const ids = [before.userId, later.userId, unverified.userId, devId];
    const got = await db.user.findMany({ where: { ...broadcastEmailRecipients(sentAt), id: { in: ids } }, select: { id: true } });
    expect(got.map((u: any) => u.id)).toEqual([before.userId]);
  });

  it("preview: the email as sent, text escaped; not in the audit log", async () => {
    const r = await call("POST", "/notifications/preview", { content: "<b>Hi</b>\nthere", link: "/papers" });
    expect(r.status).toBe(200);
    expect(r.data.html).toContain("&lt;b&gt;Hi&lt;/b&gt;<br>there");
    expect(r.data.html).toContain('/papers"');
    expect(r.data.linkValid).toBe(true);
    expect((await call("POST", "/notifications/preview", { content: "x", link: "//evil" })).data.linkValid).toBe(false);
    expect(await audits("POST /api/admin/notifications/preview")).toEqual([]);
  });

  it("finds students by name or email (2+ letters)", async () => {
    const s = await student();
    const found = await call("GET", `/students/find?q=${encodeURIComponent(`s-${s.t}`)}`);
    expect(found.data).toEqual([expect.objectContaining({ studentId: s.studentId, email: s.email, name: "Test Student", verified: true })]);
    expect((await call("GET", "/students/find?q=a")).data).toEqual([]);
  });
});

describe("support inbox", () => {
  it("a message starts Open; a reply reaches the student's bell and resolves it; it can be reopened", async () => {
    const s = await student();
    const text = `The timer froze ${s.t}`;
    expect((await s.api.post("/api/notification/sendEmailToSupport", { type: "TechnicalGlitch", content: text })).status).toBe(200);

    const open = await call("GET", `/support?status=Open&q=${encodeURIComponent(s.t)}`);
    expect(open.data.messages).toHaveLength(1);
    const msg = open.data.messages[0];
    expect(msg).toMatchObject({ type: "TechnicalGlitch", status: "Open", preview: text, replies: 0, student: { studentId: s.studentId, email: s.email } });
    expect(open.data.counts.open).toBeGreaterThan(0);

    const detail = await call("GET", `/support/${msg.id}`);
    expect(detail.data).toMatchObject({ content: text, status: "Open", replies: [], others: [], student: { name: "Test Student" } });

    expect((await call("POST", `/support/${msg.id}/reply`, { content: "" })).status).toBe(400);
    const reply = await call("POST", `/support/${msg.id}/reply`, { content: "Fixed now, try again.", sendEmail: false });
    expect(reply.status).toBe(201);
    expect(reply.data).toMatchObject({ status: "Resolved", emailQueued: false, studentId: s.studentId });
    expect((await s.bell()).find((n) => n.id === reply.data.notificationId)).toMatchObject({ subject: "Reply to your technical glitch", content: "Fixed now, try again." });

    const after = await call("GET", `/support/${msg.id}`);
    expect(after.data).toMatchObject({ status: "Resolved", resolvedBy: "Dev" });
    expect(after.data.replies).toEqual([expect.objectContaining({ content: "Fixed now, try again.", emailed: false })]);
    expect((await call("GET", `/support?q=${encodeURIComponent(s.t)}`)).data.messages).toHaveLength(0); // Open is the default
    expect((await call("GET", `/support?status=Resolved&q=${encodeURIComponent(s.t)}`)).data.messages).toHaveLength(1);
    const asNotification = (await call("GET", "/notifications")).data.items.find((n: any) => n.id === reply.data.notificationId);
    expect(asNotification).toMatchObject({ kind: "student", supportMessageId: msg.id });

    expect((await call("POST", "/support/status", { ids: [msg.id], status: "Open" })).data).toMatchObject({ updated: 1 });
    expect((await call("POST", "/support/status", { ids: [msg.id], status: "Open" })).data).toMatchObject({ updated: 0 });
    expect((await call("GET", `/support/${msg.id}`)).data).toMatchObject({ status: "Open", resolvedBy: null, resolvedAt: null });
    expect((await call("POST", "/support/status", { ids: [msg.id], status: "Closed" })).status).toBe(400);
    expect((await call("POST", "/support/status", { ids: [], status: "Open" })).status).toBe(400);
    expect((await call("GET", "/support/no-such-id")).status).toBe(404);
  });
});

describe("banner", () => {
  beforeAll(async () => {
    await db.banner.deleteMany({});
  });
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  it("new message → new id; time change → same id; students get it only inside its window; end now", async () => {
    const s = await student();
    const shown = async () => (await s.api.get("/api/banner/get")).data;

    const first = await call("PUT", "/banner", { type: "Maintenance", reason: "Down for 10 minutes", startTime: at(-60), endTime: at(60) });
    expect(first.status).toBe(200);
    expect(first.data).toMatchObject({ isNew: true, previous: null, banner: { state: "live", isbanner: true, type: "Maintenance" } });
    expect(await shown()).toMatchObject({ id: first.data.banner.id, isbanner: true, reason: "Down for 10 minutes" });

    const later = await call("PUT", "/banner", { type: "Maintenance", reason: "Down for 10 minutes", startTime: at(-60), endTime: at(120) });
    expect(later.data).toMatchObject({ isNew: false, banner: { id: first.data.banner.id } });

    const changed = await call("PUT", "/banner", { type: "Announcement", reason: "New papers are up", startTime: at(-1), endTime: at(60) });
    expect(changed.data.isNew).toBe(true);
    expect(changed.data.banner.id).not.toBe(first.data.banner.id);
    expect(await db.banner.count()).toBe(1);

    const ended = await call("POST", "/banner/end");
    expect(ended.data).toMatchObject({ state: "off", isbanner: false });
    expect((await shown()).isbanner).toBe(false);

    const scheduled = await call("PUT", "/banner", { type: "Announcement", reason: "New papers are up", startTime: at(30), endTime: at(90) });
    expect(scheduled.data.banner.state).toBe("scheduled");
    expect(await shown()).toMatchObject({ id: changed.data.banner.id, isbanner: false });

    const past = await call("PUT", "/banner", { type: "Announcement", reason: "New papers are up", startTime: at(-90), endTime: at(-30) });
    expect(past.data.banner.state).toBe("ended");
    expect((await shown()).isbanner).toBe(false);
    expect((await call("GET", "/banner")).data).toMatchObject({ state: "ended" });
  });

  it("refuses a bad banner", async () => {
    const ok = { type: "Maintenance", reason: "x", startTime: at(0), endTime: at(10) };
    expect((await call("PUT", "/banner", { ...ok, type: "Party" })).message).toMatch(/Maintenance or Announcement/);
    expect((await call("PUT", "/banner", { ...ok, reason: "  " })).message).toMatch(/message/);
    expect((await call("PUT", "/banner", { ...ok, endTime: at(-10) })).message).toMatch(/after the start/);
    expect((await call("PUT", "/banner", { ...ok, startTime: "2027-01-01T10:00" })).message).toMatch(/start time/);
    expect((await call("PUT", "/banner", { ...ok, reason: "x".repeat(301) })).message).toMatch(/under 300/);
  });
});
