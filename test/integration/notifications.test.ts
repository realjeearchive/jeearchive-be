// Notifications phase 1: the bell's read state on the server, the cached
// unread count, sending to one student, and support messages.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { waitForRedis } from "../../src/lib/redisBootstrap";
import { closeSharedClients } from "../../src/lib/shutdown";
import { broadcastService } from "../../src/services/broadcastService";
import { NotificationInbox, notificationInbox } from "../../src/services/notificationInbox";
import { NotificationSender } from "../../src/services/notificationSender";
import { SupportService } from "../../src/services/supportService";
import { seedStudent, tag } from "../helpers/seed";

const db: any = database;

beforeAll(async () => {
  await waitForRedis({ maxAttempts: 20 });
});
afterAll(async () => {
  for (const [, step] of closeSharedClients()) await Promise.resolve(step(Date.now() + 5000)).catch(() => {});
});

const personal = (studentId: string, subject: string, created_at?: Date, extra: any = {}) =>
  db.userNotifications.create({
    data: { studentId, subject, content: `${subject} body`, from: "Developer", to: "User", type: "Update", sendingMedium: [], ...(created_at ? { created_at } : {}), ...extra },
  });
const ago = (ms: number) => new Date(Date.now() - ms);

describe("the bell: list and read state", () => {
  let studentId: string;
  let other: string;
  beforeAll(async () => {
    ({ studentId } = await seedStudent(db, tag()));
    ({ studentId: other } = await seedStudent(db, tag()));
  });

  it("lists own notifications and announcements newest first, without support messages or older announcements", async () => {
    const before = await db.broadcastNotification.create({
      data: { subject: "before joining", content: "x", type: "Announcement", sendEmail: false, emailDone: true, created_at: ago(24 * 3600_000) },
    });
    const a = await personal(studentId, "own 1", ago(3000));
    const b = await broadcastService.create({ subject: "to everyone", content: "hi", type: "Announcement", sendEmail: false, link: "/dashboard" });
    await db.userNotifications.create({
      data: { studentId, subject: "my support message", content: "help", from: "User", to: "Developer", type: "TechnicalGlitch", sendingMedium: ["Email"] },
    });
    await personal(other, "someone else's");

    const items = await notificationInbox.list(studentId);
    expect(items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(items.map((i) => i.id)).not.toContain(before.id);
    expect(items[0]).toMatchObject({ subject: "to everyone", link: "/dashboard", isRead: false, from: "Developer", to: "User" });
    expect(items[1]).toMatchObject({ subject: "own 1", link: null, isRead: false });
  });

  it("counts unread, marks one read, ignores ids that aren't the student's", async () => {
    expect(await notificationInbox.unreadCount(studentId)).toBe(2);
    const [first, second] = await notificationInbox.list(studentId);
    const othersId = (await db.userNotifications.findFirst({ where: { studentId: other } })).id;

    expect(await notificationInbox.markRead(studentId, [second.id, othersId, "no-such-id"])).toBe(1);
    expect(await notificationInbox.unreadCount(studentId)).toBe(1);
    const items = await notificationInbox.list(studentId);
    expect(items.find((i) => i.id === second.id)!.isRead).toBe(true);
    expect(items.find((i) => i.id === first.id)!.isRead).toBe(false);
    expect(await db.notificationRead.count({ where: { notificationId: othersId } })).toBe(0);

    // The same again is fine.
    expect(await notificationInbox.markRead(studentId, [second.id])).toBe(1);
    expect(await notificationInbox.unreadCount(studentId)).toBe(1);
  });

  it("mark all as read: everything so far is read, a later one is not", async () => {
    await notificationInbox.markAllRead(studentId);
    expect(await notificationInbox.unreadCount(studentId)).toBe(0);
    expect((await notificationInbox.list(studentId)).every((i) => i.isRead)).toBe(true);
    expect(await db.notificationRead.count({ where: { studentId } })).toBe(0); // covered by the time now

    const later = await personal(studentId, "after mark-all", new Date(Date.now() + 1000));
    await notificationInbox.studentChanged(studentId);
    expect(await notificationInbox.unreadCount(studentId)).toBe(1);
    expect((await notificationInbox.list(studentId))[0]).toMatchObject({ id: later.id, isRead: false });
  });

  it("read state is the same for every device (it's on the server)", async () => {
    const fresh = new NotificationInbox(db); // another API instance, no shared memory
    expect(await fresh.unreadCount(studentId)).toBe(1);
  });
});

describe("unread count cache", () => {
  let studentId: string;
  beforeAll(async () => {
    ({ studentId } = await seedStudent(db, tag()));
  });

  it("is reused until the student's notifications change", async () => {
    await personal(studentId, "one");
    expect(await notificationInbox.unreadCount(studentId)).toBe(1);
    // Written straight to the DB: the cache doesn't know yet.
    await personal(studentId, "two");
    expect(await notificationInbox.unreadCount(studentId)).toBe(1);
    await notificationInbox.studentChanged(studentId);
    expect(await notificationInbox.unreadCount(studentId)).toBe(2);
  });

  it("an announcement updates every student's count", async () => {
    expect(await notificationInbox.unreadCount(studentId)).toBe(2);
    await broadcastService.create({ subject: "news", content: "x", type: "Announcement", sendEmail: false });
    expect(await notificationInbox.unreadCount(studentId)).toBe(3);
  });
});

describe("pages (load more)", () => {
  it("walks every notification once, even with equal timestamps", async () => {
    const { studentId } = await seedStudent(db, tag());
    const t0 = Date.now() - 60_000;
    const made: string[] = [];
    for (let i = 0; i < 7; i++) {
      // Pairs share a timestamp: 0&1, 2&3, 4&5.
      made.push((await personal(studentId, `n${i}`, new Date(t0 + Math.floor(i / 2) * 1000))).id);
    }
    const seen: string[] = [];
    let before: { at: Date; id: string } | undefined;
    for (let page = 0; page < 10; page++) {
      const items = await notificationInbox.list(studentId, { limit: 3, before });
      seen.push(...items.map((i) => i.id));
      if (items.length < 3) break;
      const last = items[items.length - 1];
      before = { at: last.created_at, id: last.id };
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen)).toEqual(new Set(made));
  });
});

describe("sending to one student", () => {
  const queued: any[] = [];
  const sender = new NotificationSender(db, async (m) => void queued.push(m));
  const failingQueue = new NotificationSender(db, async () => { throw new Error("broker down"); });
  let a: { userId: string; studentId: string }, b: { userId: string; studentId: string };
  let aEmail: string;
  beforeAll(async () => {
    a = await seedStudent(db, tag());
    b = await seedStudent(db, tag());
    aEmail = (await db.user.findUnique({ where: { id: a.userId } })).email;
  });
  const msg = { subject: "Your result", content: "Line 1\n<b>Line 2</b>", link: "/dashboard" };

  it("by email: saved first, email queued without a studentId", async () => {
    queued.length = 0;
    const r: any = await sender.sendToStudent({ ...msg, email: aEmail });
    expect(r).toMatchObject({ ok: true, studentId: a.studentId, emailQueued: true });
    const row = await db.userNotifications.findUnique({ where: { id: r.id } });
    expect(row).toMatchObject({ studentId: a.studentId, from: "Developer", to: "User", link: "/dashboard", type: "Update" });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ toEmail: aEmail, subject: "Your result", link: "/dashboard" });
    expect(queued[0].studentId).toBeUndefined();
    expect((await notificationInbox.list(a.studentId))[0].id).toBe(r.id);
  });

  it("old field names (to / student_Id) still work", async () => {
    const r: any = await sender.sendToStudent({ ...msg, to: aEmail, student_Id: a.studentId });
    expect(r.ok).toBe(true);
  });

  it("refuses an email and studentId of different accounts, and unknown students", async () => {
    expect(await sender.sendToStudent({ ...msg, email: aEmail, studentId: b.studentId })).toMatchObject({ ok: false, status: 400 });
    expect(await sender.sendToStudent({ ...msg, email: "nobody@example.test" })).toMatchObject({ ok: false, status: 404 });
    expect(await sender.sendToStudent({ ...msg, studentId: "no-such-student" })).toMatchObject({ ok: false, status: 404 });
    expect(await sender.sendToStudent({ ...msg })).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses bad fields", async () => {
    const base = { ...msg, studentId: a.studentId };
    expect(await sender.sendToStudent({ ...base, subject: "" })).toMatchObject({ ok: false, status: 400 });
    expect(await sender.sendToStudent({ ...base, content: " " })).toMatchObject({ ok: false, status: 400 });
    expect(await sender.sendToStudent({ ...base, type: "ForgotPassword" })).toMatchObject({ ok: false, status: 400 });
    expect(await sender.sendToStudent({ ...base, link: "https://evil.example/login" })).toMatchObject({ ok: false, status: 400 });
    expect(await sender.sendToStudent({ ...base, link: "//evil.example" })).toMatchObject({ ok: false, status: 400 });
  });

  it("in-app only: no email", async () => {
    queued.length = 0;
    const r: any = await sender.sendToStudent({ ...msg, studentId: b.studentId, sendEmail: false });
    expect(r).toMatchObject({ ok: true, emailQueued: false });
    expect(queued).toHaveLength(0);
  });

  it("the bell gets it even if the email can't be queued, and the badge updates", async () => {
    const before = await notificationInbox.unreadCount(b.studentId);
    const r: any = await failingQueue.sendToStudent({ ...msg, studentId: b.studentId });
    expect(r).toMatchObject({ ok: true, emailQueued: false });
    expect(await db.userNotifications.count({ where: { id: r.id } })).toBe(1);
    expect(await notificationInbox.unreadCount(b.studentId)).toBe(before + 1);
  });
});

describe("support messages", () => {
  const queued: any[] = [];
  const support = new SupportService(db, async (m) => void queued.push(m));
  let studentId: string;
  beforeAll(async () => {
    ({ studentId } = await seedStudent(db, tag()));
  });

  it("are saved in their own table, emailed without a studentId, and never shown in the bell", async () => {
    const r: any = await support.submit(studentId, { type: "TechnicalGlitch", content: "The timer froze <script>" });
    expect(r).toMatchObject({ ok: true, emailQueued: true });
    const row = await db.supportMessage.findUnique({ where: { id: r.id } });
    expect(row).toMatchObject({ studentId, type: "TechnicalGlitch", emailQueued: true, content: "The timer froze <script>" });
    expect(queued[0].studentId).toBeUndefined();
    expect(queued[0].subject).toContain("Technical glitch from Test Student");
    expect(await notificationInbox.list(studentId)).toHaveLength(0);
  });

  it("refuses an unknown type or an empty or huge message", async () => {
    expect(await support.submit(studentId, { type: "Announcement", content: "x" })).toMatchObject({ ok: false, status: 400 });
    expect(await support.submit(studentId, { type: "Review", content: "  " })).toMatchObject({ ok: false, status: 400 });
    expect(await support.submit(studentId, { type: "Review", content: "x".repeat(5001) })).toMatchObject({ ok: false, status: 400 });
  });

  it("developer views carry no password hash", async () => {
    const all = await support.listAll();
    const mine = all.find((g: any) => g.user?.id === studentId)!;
    expect(mine.notifications).toHaveLength(1);
    expect(JSON.stringify(all)).not.toContain('"password"');
    const one = await support.listForStudent(studentId);
    expect(one.userInformation.user).toMatchObject({ name: "Test Student" });
    expect(one.userInformation.user.password).toBeUndefined();
    expect(one.allNotificationsOfUser).toHaveLength(1);
  });
});
