// =================================================================
// services/admin/notificationAdmin.ts
// Notifications from the admin (phase 2): what was sent, who has seen it,
// how far its emails are, sending to one student or everyone, and
// removing one sent by mistake.
//
// Sending reuses the student-facing services (notificationSender for one
// student, broadcastService for everyone), so the admin and the old
// Postman routes behave the same.
//
// "Seen" uses the bell's own rule (services/notificationInbox.ts): read
// when the student opened it, or pressed "Mark all as read" after it came.
// =================================================================

import { NotificationTypes, Prisma, PrismaClient, SendingPerson, UserType } from "@prisma/client";
import { database } from "../../lib/database";
import { broadcastEmailRecipients, broadcastEmailsPerDay, broadcastEmailsPerMinute, broadcastService, BroadcastService } from "../broadcastService";
import { notificationInbox, NotificationInbox } from "../notificationInbox";
import { notificationSender, NotificationSender } from "../notificationSender";
import { CONTENT_MAX, validateNotification } from "../../utils/notificationFields";
import { normaliseLink } from "../../utils/notificationText";
import { emailTemplate } from "../../utils/emailTemplate";
import { AdminError, badRequest, notFound } from "./errors";

export const LIST_MAX = 50;

type Deps = { sender: NotificationSender; broadcasts: BroadcastService; inbox: Pick<NotificationInbox, "studentChanged" | "broadcastChanged"> };

const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const emailed = (medium: unknown) => Array.isArray(medium) && medium.includes("Email");

export class NotificationAdminService {
  constructor(
    private db: PrismaClient,
    private deps: Deps = { sender: notificationSender, broadcasts: broadcastService, inbox: notificationInbox },
  ) {}

  /** Students who get an announcement made at `at` (accounts created by then), and how many have seen it. */
  private async broadcastReach(id: string, at: Date) {
    const audience: Prisma.studentProfileWhereInput = { user: { created_at: { lte: at } } };
    const [students, seen] = await Promise.all([
      this.db.studentProfile.count({ where: audience }),
      this.db.studentProfile.count({
        where: { ...audience, OR: [{ notificationsReadAt: { gte: at } }, { notificationReads: { some: { notificationId: id } } }] },
      }),
    ]);
    return { students, seen };
  }

  /** Announcement emails sent today (UTC day, like the email worker) against the daily cap. */
  async emailToday(now = new Date()) {
    const day = await this.db.broadcastNotification.aggregate({ where: { emailDay: utcDay(now) }, _sum: { emailSentToday: true } });
    return { sentToday: day._sum.emailSentToday ?? 0, perDay: broadcastEmailsPerDay(), perMinute: broadcastEmailsPerMinute() };
  }

  /** The latest notifications, both kinds, newest first. */
  async list() {
    const [broadcasts, direct, students, recipients, email] = await Promise.all([
      this.db.broadcastNotification.findMany({
        orderBy: { created_at: "desc" },
        take: LIST_MAX,
        select: { id: true, subject: true, type: true, link: true, created_at: true, sendEmail: true, emailDone: true, emailSent: true, emailFailed: true },
      }),
      this.db.userNotifications.findMany({
        where: { from: SendingPerson.Developer, to: SendingPerson.User },
        orderBy: { created_at: "desc" },
        take: LIST_MAX,
        select: {
          id: true, subject: true, type: true, link: true, created_at: true, sendingMedium: true, supportMessageId: true,
          user: { select: { id: true, notificationsReadAt: true, user: { select: { name: true, email: true } } } },
        },
      }),
      this.db.studentProfile.count(),
      this.db.user.count({ where: broadcastEmailRecipients() }),
      this.emailToday(),
    ]);

    const directRead = new Set(
      direct.length
        ? (await this.db.notificationRead.findMany({
            where: { notificationId: { in: direct.map((d) => d.id) } },
            select: { notificationId: true },
          })).map((r) => r.notificationId)
        : [],
    );
    const [reach, emailTo] = await Promise.all([
      Promise.all(broadcasts.map((b) => this.broadcastReach(b.id, b.created_at))),
      Promise.all(broadcasts.map((b) => (b.sendEmail ? this.db.user.count({ where: broadcastEmailRecipients(b.created_at) }) : 0))),
    ]);

    const items = [
      ...broadcasts.map((b, i) => ({
        id: b.id, kind: "everyone" as const, subject: b.subject, type: b.type, link: b.link, created_at: b.created_at,
        student: null, supportMessageId: null,
        reach: reach[i],
        email: b.sendEmail ? { done: b.emailDone, sent: b.emailSent, failed: b.emailFailed, recipients: emailTo[i] } : null,
      })),
      ...direct.map((d) => ({
        id: d.id, kind: "student" as const, subject: d.subject, type: d.type, link: d.link, created_at: d.created_at,
        student: { studentId: d.user.id, name: d.user.user?.name ?? null, email: d.user.user?.email ?? null },
        supportMessageId: d.supportMessageId,
        reach: {
          students: 1,
          seen: directRead.has(d.id) || (!!d.user.notificationsReadAt && d.user.notificationsReadAt >= d.created_at) ? 1 : 0,
        },
        email: emailed(d.sendingMedium) ? { queued: true } : null,
      })),
    ]
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .slice(0, LIST_MAX);

    return { items, students, recipients, email };
  }

  /** One notification with its full text. */
  async get(id: string) {
    const b = await this.db.broadcastNotification.findUnique({ where: { id } });
    if (b) {
      const [reach, recipients, by] = await Promise.all([
        this.broadcastReach(b.id, b.created_at),
        this.db.user.count({ where: broadcastEmailRecipients(b.created_at) }),
        b.createdBy ? this.db.user.findUnique({ where: { id: b.createdBy }, select: { name: true } }) : null,
      ]);
      return {
        id: b.id, kind: "everyone" as const, subject: b.subject, content: b.content, type: b.type, link: b.link,
        created_at: b.created_at, createdBy: by?.name ?? null, student: null, supportMessageId: null, reach,
        email: b.sendEmail ? { done: b.emailDone, sent: b.emailSent, failed: b.emailFailed, recipients } : null,
      };
    }

    const d = await this.db.userNotifications.findFirst({
      where: { id, from: SendingPerson.Developer, to: SendingPerson.User },
      include: { user: { select: { id: true, notificationsReadAt: true, user: { select: { name: true, email: true } } } } },
    });
    if (!d) throw notFound("Notification");
    const row = await this.db.notificationRead.findUnique({ where: { studentId_notificationId: { studentId: d.studentId, notificationId: d.id } } });
    const coveredAt = d.user.notificationsReadAt && d.user.notificationsReadAt >= d.created_at ? d.user.notificationsReadAt : null;
    return {
      id: d.id, kind: "student" as const, subject: d.subject, content: d.content, type: d.type, link: d.link,
      created_at: d.created_at, createdBy: null,
      student: { studentId: d.user.id, name: d.user.user?.name ?? null, email: d.user.user?.email ?? null },
      supportMessageId: d.supportMessageId,
      reach: { students: 1, seen: row || coveredAt ? 1 : 0, seenAt: row?.readAt ?? coveredAt },
      email: emailed(d.sendingMedium) ? { queued: true } : null,
    };
  }

  /**
   * body: { audience: "everyone" | "student", subject, content, type?,
   *         link?, sendEmail?, and for one student: studentId or email }
   */
  async send(body: any, createdBy: string) {
    if (body?.audience === "everyone") {
      const v = validateNotification(body, { subjectMax: 255, defaultType: NotificationTypes.Announcement });
      if (!v.ok) throw badRequest(v.message);
      const row = await this.deps.broadcasts.create({ ...v.value, createdBy });
      return { kind: "everyone" as const, id: row.id, sendEmail: row.sendEmail, studentId: null };
    }
    if (body?.audience === "student") {
      const r = await this.deps.sender.sendToStudent(body);
      if (!r.ok) throw new AdminError(r.status, r.message, r.status === 404 ? "NOT_FOUND" : "BAD_REQUEST");
      return { kind: "student" as const, id: r.id, sendEmail: r.emailQueued, studentId: r.studentId };
    }
    throw badRequest("Pick who gets it: one student or everyone.");
  }

  /**
   * Removes a notification from the bell. Emails already sent can't be
   * taken back; an announcement still emailing stops.
   */
  async remove(id: string) {
    const b = await this.db.broadcastNotification.findUnique({ where: { id }, select: { id: true, subject: true, sendEmail: true, emailDone: true, emailSent: true } });
    if (b) {
      await this.db.$transaction([
        this.db.notificationRead.deleteMany({ where: { notificationId: id } }),
        this.db.broadcastNotification.delete({ where: { id } }),
      ]);
      await this.deps.inbox.broadcastChanged();
      return { kind: "everyone" as const, subject: b.subject, emailsSent: b.emailSent, stoppedEmails: b.sendEmail && !b.emailDone };
    }
    const d = await this.db.userNotifications.findFirst({
      where: { id, from: SendingPerson.Developer, to: SendingPerson.User },
      select: { id: true, subject: true, studentId: true, sendingMedium: true },
    });
    if (!d) throw notFound("Notification");
    await this.db.$transaction([
      this.db.notificationRead.deleteMany({ where: { notificationId: id } }),
      this.db.userNotifications.delete({ where: { id } }),
    ]);
    await this.deps.inbox.studentChanged(d.studentId);
    return { kind: "student" as const, subject: d.subject, emailsSent: emailed(d.sendingMedium) ? 1 : 0, stoppedEmails: false };
  }

  /** The email as students get it (the same template the worker sends). */
  preview(body: any) {
    const content = typeof body?.content === "string" ? body.content.slice(0, CONTENT_MAX) : "";
    const link = normaliseLink(body?.link);
    return { html: emailTemplate(content, link ?? null), linkValid: link !== undefined };
  }

  /** Students whose name or email contains `q` (to pick one to send to). */
  async findStudents(q: unknown) {
    const text = typeof q === "string" ? q.trim() : "";
    if (text.length < 2) return [];
    const users = await this.db.user.findMany({
      where: { type: UserType.Student, student_profile: { isNot: null }, OR: [{ email: { contains: text } }, { name: { contains: text } }] },
      orderBy: { created_at: "desc" },
      take: 8,
      select: { name: true, email: true, created_at: true, is_verified: true, student_profile: { select: { id: true, class: true } } },
    });
    return users.map((u) => ({
      studentId: u.student_profile!.id, name: u.name, email: u.email, class: u.student_profile!.class,
      joined: u.created_at, verified: u.is_verified,
    }));
  }
}

export const notificationAdmin = new NotificationAdminService(database);
