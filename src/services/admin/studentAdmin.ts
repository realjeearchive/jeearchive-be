// =================================================================
// services/admin/studentAdmin.ts
// Students in the admin (phase 3): search by name, email or phone, one
// student's profile, tests, practice and messages, and two support
// actions: sign out everywhere, and mark the email verified.
//
// A sign-up that never entered its email code has a user row but no
// studentProfile yet (the profile is made when the code is checked), so
// the list is built from accounts, not profiles.
//
// "Last seen" is the newest sign-in session: sessions are renewed every
// 15 minutes of use (the access token's lifetime), so it shows when the
// student last used the site without writing anything new.
// (`user.lastVisited` is never updated after sign-up.)
// =================================================================

import { Prisma, PrismaClient, SendingPerson, UserType } from "@prisma/client";
import { database } from "../../lib/database";
import { refreshSessionService } from "../refreshSessionService";
import { phoneCandidates } from "../../utils/phoneSearch";
import { AdminError, badRequest, notFound } from "./errors";

export const PAGE_SIZE = 50;
const TESTS_SHOWN = 20;
const ACTIVITY_DAYS = 30;
const DAY_MS = 24 * 3600 * 1000;

export type StudentFilter = "all" | "unverified" | "onboarding" | "done";
const FILTERS: StudentFilter[] = ["all", "unverified", "onboarding", "done"];
/** Onboarding steps after the email code: class, then gender and category, then phone. */
export const ONBOARDING_STEPS = 3;

const studentWhere = (extra: Prisma.userWhereInput = {}): Prisma.userWhereInput => ({ type: UserType.Student, ...extra });

export class StudentAdminService {
  constructor(
    private db: PrismaClient,
    private sessions: Pick<typeof refreshSessionService, "revokeAll"> = refreshSessionService,
  ) {}

  /** When each user last used the site (newest session), by user id. */
  private async lastSeen(userIds: string[]) {
    if (userIds.length === 0) return new Map<string, Date>();
    const rows = await this.db.refreshSession.groupBy({
      by: ["userId"],
      where: { userId: { in: userIds } },
      _max: { created_at: true },
    });
    return new Map(rows.filter((r) => r._max.created_at).map((r) => [r.userId, r._max.created_at!]));
  }

  /** Newest first, 50 a page. q: name, email or phone. */
  async list(opts: { q?: unknown; filter?: unknown; page?: unknown } = {}) {
    const q = typeof opts.q === "string" ? opts.q.trim().slice(0, 100) : "";
    const filter = (FILTERS as unknown[]).includes(opts.filter) ? (opts.filter as StudentFilter) : "all";
    const page = Math.max(0, Math.min(10_000, Math.floor(Number(opts.page) || 0)));

    const and: Prisma.userWhereInput[] = [];
    if (q) {
      const phones = phoneCandidates(q);
      and.push({
        OR: [
          { email: { contains: q } },
          { name: { contains: q } },
          ...(phones.length ? [{ student_profile: { phone: { in: phones } } }] : []),
        ],
      });
    }
    if (filter === "unverified") and.push({ is_verified: false });
    if (filter === "onboarding") and.push({ is_verified: true, OR: [{ student_profile: null }, { student_profile: { stage: { lt: ONBOARDING_STEPS } } }] });
    if (filter === "done") and.push({ is_verified: true, student_profile: { stage: { gte: ONBOARDING_STEPS } } });
    const where = studentWhere(and.length ? { AND: and } : {});

    const [total, users] = await Promise.all([
      this.db.user.count({ where }),
      this.db.user.findMany({
        where,
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        skip: page * PAGE_SIZE,
        take: PAGE_SIZE,
        select: {
          id: true, name: true, email: true, created_at: true, is_verified: true,
          student_profile: { select: { id: true, class: true, stage: true, overallAnalytics: { select: { uniqueTestAttempts: true, practiceAttempts: true } } } },
        },
      }),
    ]);
    const seen = await this.lastSeen(users.map((u) => u.id));

    return {
      students: users.map((u) => ({
        id: u.id,
        studentId: u.student_profile?.id ?? null,
        name: u.name,
        email: u.email,
        verified: u.is_verified,
        class: u.student_profile?.class ?? null,
        stage: u.student_profile?.stage ?? null,
        tests: u.student_profile?.overallAnalytics?.uniqueTestAttempts ?? 0,
        practice: u.student_profile?.overallAnalytics?.practiceAttempts ?? 0,
        joined: u.created_at,
        lastSeen: seen.get(u.id) ?? null,
      })),
      total,
      page,
      pageSize: PAGE_SIZE,
    };
  }

  /** The account of a student, by user id or student (profile) id. */
  private async account(id: string) {
    if (typeof id !== "string" || !id || id.length > 64) throw notFound("Student");
    const u = await this.db.user.findFirst({
      where: studentWhere({ OR: [{ id }, { student_profile: { id } }] }),
      select: { id: true, name: true, email: true, created_at: true, is_verified: true, student_profile: { select: { id: true } } },
    });
    if (!u) throw notFound("Student");
    return u;
  }

  /** One student: profile, tests, practice, recent messages. */
  async get(id: string, now = new Date()) {
    const u = await this.account(id);
    const sid = u.student_profile?.id ?? null;

    const [profile, sessions, seen] = await Promise.all([
      sid
        ? this.db.studentProfile.findUnique({
            where: { id: sid },
            select: {
              class: true, category: true, gender: true, phone: true, phone_country_code: true, stage: true, streak: true, maximumStreak: true,
              overallAnalytics: {
                select: {
                  testAttempts: true, uniqueTestAttempts: true, testMarksEarned: true, testMaxPossible: true, testTimeSpent: true,
                  practiceAttempts: true, uniquePracticeAttempts: true, practiceMarksEarned: true, practiceMaxPossible: true, practiceTimeSpent: true,
                },
              },
            },
          })
        : null,
      this.db.refreshSession.count({ where: { userId: u.id, revoked_at: null, expires_at: { gt: now } } }),
      this.lastSeen([u.id]),
    ]);

    const [tests, activity, notifications, support] = sid
      ? await Promise.all([
          this.db.testStatus.findMany({
            where: { studentId: sid },
            orderBy: { created_at: "desc" },
            take: TESTS_SHOWN,
            select: {
              id: true, status: true, created_at: true, updated_at: true,
              papers: { select: { id: true, year: true, month: true, date: true, shift: true, exam: { select: { name: true } } } },
              summary: { select: { totalScore: true, maxScore: true, percentage: true, accuracy: true, timeTaken: true } },
            },
          }),
          this.db.dailyActivityLog.findMany({
            where: { studentId: sid, date: { gte: new Date(now.getTime() - ACTIVITY_DAYS * DAY_MS) } },
            orderBy: { date: "asc" },
            select: { date: true, questionsSolved: true, questionsCorrect: true, timeSpent: true },
          }),
          this.db.userNotifications.findMany({
            where: { studentId: sid, from: SendingPerson.Developer, to: SendingPerson.User },
            orderBy: { created_at: "desc" },
            take: 5,
            select: { id: true, subject: true, created_at: true },
          }),
          this.db.supportMessage.findMany({
            where: { studentId: sid },
            orderBy: { created_at: "desc" },
            take: 5,
            select: { id: true, type: true, status: true, content: true, created_at: true },
          }),
        ])
      : [[], [], [], []];

    const o = profile?.overallAnalytics;
    const pct = (got?: number, max?: number) => (got !== undefined && max ? Math.round((got / max) * 1000) / 10 : null);

    return {
      id: u.id,
      studentId: sid,
      name: u.name,
      email: u.email,
      verified: u.is_verified,
      joined: u.created_at,
      lastSeen: seen.get(u.id) ?? null,
      devices: sessions,
      profile: profile && {
        class: profile.class,
        category: profile.category,
        gender: profile.gender,
        phone: profile.phone === null ? null : `${profile.phone_country_code ?? ""} ${profile.phone}`.trim(),
        stage: profile.stage,
        streak: profile.streak,
        bestStreak: profile.maximumStreak,
      },
      totals: {
        tests: o?.uniqueTestAttempts ?? 0,
        testAttempts: o?.testAttempts ?? 0,
        testScore: pct(o?.testMarksEarned, o?.testMaxPossible),
        testTime: o?.testTimeSpent ?? 0,
        practice: o?.practiceAttempts ?? 0,
        practiceQuestions: o?.uniquePracticeAttempts ?? 0,
        practiceScore: pct(o?.practiceMarksEarned, o?.practiceMaxPossible),
        practiceTime: o?.practiceTimeSpent ?? 0,
      },
      tests: tests.map((t) => ({
        id: t.id,
        status: t.status,
        started: t.created_at,
        updated: t.updated_at,
        paper: { id: t.papers.id, exam: t.papers.exam.name, year: t.papers.year, month: t.papers.month, date: t.papers.date, shift: t.papers.shift },
        result: t.summary,
      })),
      activity: activity.map((a) => ({ day: a.date.toISOString().slice(0, 10), questions: a.questionsSolved, correct: a.questionsCorrect, time: a.timeSpent })),
      notifications,
      support: support.map((s) => ({ id: s.id, type: s.type, status: s.status, created_at: s.created_at, preview: s.content.length > 120 ? `${s.content.slice(0, 120).trimEnd()}…` : s.content })),
    };
  }

  /** Ends every sign-in of this student (they sign in again on each device). */
  async signOut(id: string, now = new Date()) {
    const u = await this.account(id);
    const devices = await this.db.refreshSession.count({ where: { userId: u.id, revoked_at: null, expires_at: { gt: now } } });
    await this.sessions.revokeAll(u.id);
    return { id: u.id, email: u.email, devices };
  }

  /**
   * Marks the email verified, as if the student had entered the code
   * (for a code that never arrived). Makes the profile the same way.
   */
  async verify(id: string) {
    const u = await this.account(id);
    if (u.is_verified) throw new AdminError(409, "This email is already verified.", "ALREADY_VERIFIED");
    const changed = await this.db.user.updateMany({ where: { id: u.id, is_verified: false }, data: { is_verified: true, type: UserType.Student } });
    if (changed.count === 0) throw badRequest("This account changed just now. Reload and try again.");
    const profile = await this.db.studentProfile.upsert({ where: { user_id: u.id }, update: {}, create: { user_id: u.id }, select: { id: true } });
    return { id: u.id, studentId: profile.id, email: u.email };
  }
}

export const studentAdmin = new StudentAdminService(database);
