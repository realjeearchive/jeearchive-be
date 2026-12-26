// =================================================================
// services/admin/overviewAdmin.ts
// The admin's Overview (phase 3): students, new sign-ups, who used the
// site, tests and practice, a daily chart, and what needs the admin.
//
// Days are India days (midnight IST). The numbers are kept for 5 minutes
// per range, so opening the page again costs nothing; what needs the
// admin (open support messages, draft papers) is always fresh.
//
// Counting by day is done in SQL (GROUP BY), never by reading rows: the
// TiDB HTTP driver returns at most 10,000 rows per query.
//
// "Used the site" = students with a sign-in session started or renewed in
// the period (sessions renew every 15 minutes of use, and a student's
// newest session is never cleaned up early).
// =================================================================

import { PaperStatus, Prisma, PrismaClient, SupportStatus, TestState, UserType } from "@prisma/client";
import { database } from "../../lib/database";
import { notificationAdmin, NotificationAdminService } from "./notificationAdmin";
import { istDate, istDayStart } from "../../utils/istDay";
import { ONBOARDING_STEPS } from "./studentAdmin";

const DAY_MS = 24 * 3600 * 1000;
const CACHE_MS = 5 * 60_000;
export const RANGES = [7, 30] as const;
export type Range = (typeof RANGES)[number];

const sqlTime = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
/** A DATE column from a raw query: a Date at midnight UTC, or a string. */
const dayKey = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const change = (now: number, before: number) => (before > 0 ? Math.round(((now - before) / before) * 100) : null);

export class OverviewAdminService {
  private cache = new Map<Range, { at: number; data: Awaited<ReturnType<OverviewAdminService["numbers"]>> }>();

  constructor(
    private db: PrismaClient,
    private notifications: Pick<NotificationAdminService, "emailToday"> = notificationAdmin,
  ) {}

  private async perDay(table: "user" | "testStatus", since: Date): Promise<Map<string, number>> {
    const where =
      table === "user"
        ? Prisma.sql`type = ${UserType.Student} AND is_verified = 1 AND created_at >= ${sqlTime(since)}`
        : Prisma.sql`created_at >= ${sqlTime(since)}`;
    const rows = await this.db.$queryRaw<{ d: unknown; c: unknown }[]>`
      SELECT DATE(created_at + INTERVAL 330 MINUTE) AS d, COUNT(*) AS c
      FROM ${Prisma.raw(table === "user" ? "`user`" : "testStatus")}
      WHERE ${where}
      GROUP BY d`;
    return new Map(rows.map((r) => [dayKey(r.d), n(r.c)]));
  }

  /** Students who used the site since `since`. */
  private async usedSince(since: Date): Promise<number> {
    const [row] = await this.db.$queryRaw<{ c: unknown }[]>`
      SELECT COUNT(DISTINCT s.userId) AS c
      FROM refreshSession s JOIN \`user\` u ON u.id = s.userId
      WHERE s.created_at >= ${sqlTime(since)} AND u.type = ${UserType.Student}`;
    return n(row?.c);
  }

  private async numbers(range: Range, now: Date) {
    const today = istDayStart(now);
    const start = istDayStart(now, range - 1);
    const before = istDayStart(now, 2 * range - 1);
    const students = { type: UserType.Student, is_verified: true };
    // The daily practice log is kept by UTC day; use the UTC dates of the range.
    const practiceFrom = new Date(`${istDate(start)}T00:00:00.000Z`);

    const [total, onboarded, fresh, freshBefore, unverified, usedToday, usedRange, signups, tests, finishedToday, finishedRange, practice] = await Promise.all([
      this.db.user.count({ where: students }),
      this.db.user.count({ where: { ...students, student_profile: { stage: { gte: ONBOARDING_STEPS } } } }),
      this.db.user.count({ where: { ...students, created_at: { gte: start } } }),
      this.db.user.count({ where: { ...students, created_at: { gte: before, lt: start } } }),
      this.db.user.count({ where: { type: UserType.Student, is_verified: false, created_at: { gte: start } } }),
      this.usedSince(today),
      this.usedSince(start),
      this.perDay("user", start),
      this.perDay("testStatus", start),
      this.db.testStatus.count({ where: { status: TestState.COMPLETED, updated_at: { gte: today } } }),
      this.db.testStatus.count({ where: { status: TestState.COMPLETED, updated_at: { gte: start } } }),
      this.db.$queryRaw<{ q: unknown; s: unknown }[]>`
        SELECT COALESCE(SUM(questionsSolved), 0) AS q, COUNT(DISTINCT studentId) AS s
        FROM DailyActivityLog WHERE date >= ${sqlTime(practiceFrom)}`,
    ]);

    const days = Array.from({ length: range }, (_, i) => istDate(new Date(start.getTime() + i * DAY_MS)));
    const startedRange = [...tests.values()].reduce((a, b) => a + b, 0);
    return {
      range,
      students: { total, onboarded, new: fresh, change: change(fresh, freshBefore), unverified },
      used: { today: usedToday, range: usedRange },
      tests: { today: tests.get(istDate(now)) ?? 0, finishedToday, range: startedRange, finishedRange },
      practice: { questions: n(practice[0]?.q), students: n(practice[0]?.s) },
      daily: days.map((day) => ({ day, signups: signups.get(day) ?? 0, tests: tests.get(day) ?? 0 })),
      at: now,
    };
  }

  async get(rangeIn: unknown, now = new Date()) {
    const range: Range = (RANGES as readonly unknown[]).includes(Number(rangeIn)) ? (Number(rangeIn) as Range) : 7;
    let hit = this.cache.get(range);
    if (!hit || now.getTime() - hit.at > CACHE_MS) {
      hit = { at: now.getTime(), data: await this.numbers(range, now) };
      this.cache.set(range, hit);
    }

    const [openSupport, latestSupport, drafts, email] = await Promise.all([
      this.db.supportMessage.count({ where: { status: SupportStatus.Open } }),
      this.db.supportMessage.findMany({
        where: { status: SupportStatus.Open },
        orderBy: { created_at: "desc" },
        take: 3,
        select: { id: true, type: true, content: true, created_at: true, student: { select: { user: { select: { name: true } } } } },
      }),
      this.db.papers.findMany({
        where: { status: PaperStatus.Draft },
        orderBy: { updated_at: "desc" },
        take: 5,
        select: { id: true, year: true, month: true, date: true, shift: true, totalQuestions: true, updated_at: true, exam: { select: { name: true } } },
      }),
      this.notifications.emailToday(now),
    ]);

    return {
      ...hit.data,
      attention: {
        support: {
          open: openSupport,
          latest: latestSupport.map((m) => ({
            id: m.id, type: m.type, created_at: m.created_at, name: m.student?.user?.name ?? null,
            preview: m.content.length > 90 ? `${m.content.slice(0, 90).trimEnd()}…` : m.content,
          })),
        },
        drafts: drafts.map((p) => ({ id: p.id, exam: p.exam.name, year: p.year, month: p.month, date: p.date, shift: p.shift, questions: p.totalQuestions ?? 0, updated_at: p.updated_at })),
        email,
      },
    };
  }

  /** For tests. */
  clearCache() {
    this.cache.clear();
  }
}

export const overviewAdmin = new OverviewAdminService(database);
