// =================================================================
// services/notificationInbox.ts
// A student's notifications (the bell): their own notifications
// (userNotifications, to = User) plus announcements to everyone
// (broadcastNotification, those created after the account was).
//
// Read state is kept on the server, so every device agrees. Before, each
// browser kept its own list of read ids in localStorage, and logging out
// cleared it, so every old notification came back as unread.
//   - studentProfile.notificationsReadAt: "Mark all as read". Anything
//     created at or before it is read.
//   - notificationRead: one row per notification read after that time.
//
// The unread count is asked for every ~90 s by every open tab, so it is
// cached in Redis. A cached count is only used while both versions it was
// computed with are unchanged:
//   notif:broadcast:ver     raised when an announcement is created
//   <sid>:notif:ver         raised when the student gets a notification
//                           or reads one
// =================================================================

import { PrismaClient, SendingPerson } from "@prisma/client";
import { database } from "../lib/database";
import redisManager from "../lib/redisManager";
import { metrics } from "../lib/metrics";

export const PAGE_DEFAULT = 50; // GET /getNotification without ?limit (older frontends)
export const PAGE_MAX = 50;
export const COUNT_CAP = 100; // the bell shows "99+" above 99
export const MARK_READ_MAX = 100;

const COUNT_TTL_SECONDS = 600;
const VERSION_TTL_SECONDS = 7 * 24 * 3600;
const BROADCAST_VER = "notif:broadcast:ver";
const keys = (studentId: string) => ({ ver: `${studentId}:notif:ver`, count: `${studentId}:notif:unread` });

export interface InboxItem {
  id: string;
  subject: string;
  content: string;
  studentId: string;
  created_at: Date;
  sendingMedium: unknown;
  from: SendingPerson;
  to: SendingPerson;
  type: string;
  link: string | null;
  isRead: boolean;
}

export interface Cursor {
  at: Date;
  id: string;
}

const NEWEST_FIRST = [{ created_at: "desc" as const }, { id: "desc" as const }];
const newestFirst = (a: { created_at: Date; id: string }, b: { created_at: Date; id: string }) =>
  b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const olderThan = (c?: Cursor) =>
  c ? { OR: [{ created_at: { lt: c.at } }, { created_at: c.at, id: { lt: c.id } }] } : {};

export class NotificationInbox {
  constructor(private db: PrismaClient) {}

  private redis() {
    return redisManager.getDashboardRedis();
  }

  /** When the account was created (announcements before it are not shown) and the "read all" time. */
  private async readState(studentId: string) {
    const p = await this.db.studentProfile.findUnique({
      where: { id: studentId },
      select: { notificationsReadAt: true, user: { select: { created_at: true } } },
    });
    if (!p) return null;
    return { joinedAt: p.user?.created_at ?? null, readAllAt: p.notificationsReadAt ?? null };
  }

  /** One page of notifications, newest first. */
  async list(studentId: string, opts: { limit?: number; before?: Cursor } = {}): Promise<InboxItem[]> {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? PAGE_DEFAULT), 1), PAGE_MAX);
    const state = await this.readState(studentId);
    if (!state) return [];

    const [own, broadcasts] = await Promise.all([
      this.db.userNotifications.findMany({
        where: { studentId, to: SendingPerson.User, ...olderThan(opts.before) },
        orderBy: NEWEST_FIRST,
        take: limit,
      }),
      state.joinedAt
        ? this.db.broadcastNotification.findMany({
            where: { created_at: { gte: state.joinedAt }, ...olderThan(opts.before) },
            orderBy: NEWEST_FIRST,
            take: limit,
            select: { id: true, subject: true, content: true, type: true, created_at: true, sendEmail: true, link: true },
          })
        : Promise.resolve([]),
    ]);

    const items = [
      ...own.map((n) => ({
        id: n.id, subject: n.subject, content: n.content, studentId, created_at: n.created_at,
        sendingMedium: n.sendingMedium, from: n.from, to: n.to, type: n.type, link: n.link ?? null,
      })),
      ...broadcasts.map((b) => ({
        id: b.id, subject: b.subject, content: b.content, studentId, created_at: b.created_at,
        sendingMedium: b.sendEmail ? ["Email"] : [], from: SendingPerson.Developer, to: SendingPerson.User,
        type: b.type, link: b.link ?? null,
      })),
    ].sort(newestFirst).slice(0, limit);

    const readAllAt = state.readAllAt;
    const toCheck = items.filter((i) => !readAllAt || i.created_at > readAllAt).map((i) => i.id);
    const read = new Set(
      toCheck.length
        ? (await this.db.notificationRead.findMany({
            where: { studentId, notificationId: { in: toCheck } },
            select: { notificationId: true },
          })).map((r) => r.notificationId)
        : [],
    );
    return items.map((i) => ({ ...i, isRead: (!!readAllAt && i.created_at <= readAllAt) || read.has(i.id) }));
  }

  /** Unread notifications, at most COUNT_CAP. Cached; Redis errors just compute it. */
  async unreadCount(studentId: string): Promise<number> {
    const k = keys(studentId);
    let versions: [string, string] | null = null;
    try {
      const [g, v, raw] = (await this.redis().mGet([BROADCAST_VER, k.ver, k.count])) as (string | null)[];
      versions = [g ?? "0", v ?? "0"];
      if (raw) {
        const c = JSON.parse(raw);
        if (c && c.g === versions[0] && c.v === versions[1] && typeof c.n === "number") {
          metrics.inc("notifications.count.hit");
          return c.n;
        }
      }
    } catch (err: any) {
      console.error("notification count cache read failed:", err?.message ?? err);
    }

    metrics.inc("notifications.count.miss");
    const n = await this.computeUnread(studentId);
    if (versions) {
      // Stored with the versions read BEFORE computing: if anything changed
      // meanwhile, a version moved on and this value is never used.
      try {
        await this.redis().set(k.count, JSON.stringify({ g: versions[0], v: versions[1], n }), { EX: COUNT_TTL_SECONDS });
      } catch (err: any) {
        console.error("notification count cache write failed:", err?.message ?? err);
      }
    }
    return n;
  }

  private async computeUnread(studentId: string): Promise<number> {
    const state = await this.readState(studentId);
    if (!state) return 0;
    const after = state.readAllAt ? { gt: state.readAllAt } : {};
    const [own, broadcasts] = await Promise.all([
      this.db.userNotifications.findMany({
        where: { studentId, to: SendingPerson.User, created_at: after },
        orderBy: NEWEST_FIRST,
        take: COUNT_CAP,
        select: { id: true },
      }),
      state.joinedAt
        ? this.db.broadcastNotification.findMany({
            where: { created_at: { gte: state.joinedAt, ...after } },
            orderBy: NEWEST_FIRST,
            take: COUNT_CAP,
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);
    const ids = [...own, ...broadcasts].map((r) => r.id);
    if (ids.length === 0) return 0;
    const read = await this.db.notificationRead.count({ where: { studentId, notificationId: { in: ids } } });
    return Math.min(ids.length - read, COUNT_CAP);
  }

  /** Marks these notifications read. Ids that aren't this student's are ignored. Returns how many were valid. */
  async markRead(studentId: string, ids: string[]): Promise<number> {
    const wanted = [...new Set(ids)].slice(0, MARK_READ_MAX);
    if (wanted.length === 0) return 0;
    const state = await this.readState(studentId);
    if (!state) return 0;
    const [own, broadcasts] = await Promise.all([
      this.db.userNotifications.findMany({
        where: { id: { in: wanted }, studentId, to: SendingPerson.User },
        select: { id: true },
      }),
      state.joinedAt
        ? this.db.broadcastNotification.findMany({
            where: { id: { in: wanted }, created_at: { gte: state.joinedAt } },
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);
    const valid = [...own, ...broadcasts].map((r) => r.id);
    if (valid.length === 0) return 0;
    await this.db.notificationRead.createMany({
      data: valid.map((notificationId) => ({ studentId, notificationId })),
      skipDuplicates: true,
    });
    await this.studentChanged(studentId);
    return valid.length;
  }

  /**
   * "Mark all as read": moves the read-all time to the newest notification
   * the student can see (not to "now", so one created a moment later, or
   * with the database clock ahead of this server's, stays unread).
   */
  async markAllRead(studentId: string): Promise<void> {
    const started = new Date();
    const state = await this.readState(studentId);
    if (!state) return;
    const [own, broadcast] = await Promise.all([
      this.db.userNotifications.findFirst({
        where: { studentId, to: SendingPerson.User },
        orderBy: { created_at: "desc" },
        select: { created_at: true },
      }),
      state.joinedAt
        ? this.db.broadcastNotification.findFirst({
            where: { created_at: { gte: state.joinedAt } },
            orderBy: { created_at: "desc" },
            select: { created_at: true },
          })
        : Promise.resolve(null),
    ]);
    const newest = [own?.created_at, broadcast?.created_at].filter((d): d is Date => !!d);
    if (newest.length === 0) return;
    const at = new Date(Math.max(...newest.map((d) => d.getTime())));
    if (state.readAllAt && state.readAllAt >= at) return;
    await this.db.studentProfile.update({ where: { id: studentId }, data: { notificationsReadAt: at } });
    // Rows read before this call are all covered by the new time now.
    await this.db.notificationRead
      .deleteMany({ where: { studentId, readAt: { lte: started } } })
      .catch((err: any) => console.error("notificationRead cleanup failed:", err?.message ?? err));
    await this.studentChanged(studentId);
  }

  /** The student got a notification or read one: their cached count is out of date. Never throws. */
  async studentChanged(studentId: string): Promise<void> {
    try {
      const k = keys(studentId);
      await this.redis().multi().incr(k.ver).expire(k.ver, VERSION_TTL_SECONDS).del(k.count).exec();
    } catch (err: any) {
      console.error("notification count invalidate failed:", err?.message ?? err);
    }
  }

  /** An announcement was created: every cached count is out of date. Never throws. */
  async broadcastChanged(): Promise<void> {
    try {
      await this.redis().incr(BROADCAST_VER);
    } catch (err: any) {
      console.error("notification broadcast invalidate failed:", err?.message ?? err);
    }
  }
}

export const notificationInbox = new NotificationInbox(database);
