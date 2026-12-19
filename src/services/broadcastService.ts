// =================================================================
// services/broadcastService.ts
// Announcements to all students (plan step 3.6).
//
// Before: the admin request loaded every user, sent each email through
// Brevo inside the HTTP request, wrote one notification row per user, and
// crashed on the first user without a profile, stopping halfway.
//
// Now: the request stores ONE broadcastNotification row and returns 202.
// Students see it in their notification list (created after they joined).
// The email worker sends the emails a few per minute under a daily cap, so
// OTP / password-reset emails always keep part of the Brevo quota.
// =================================================================

import { NotificationTypes, PrismaClient, SendingPerson } from "@prisma/client";
import { database } from "../lib/database";
import { NotificationBuilder } from "../interfaces/notificationBuilder";
import { INotificationService } from "../interfaces/notificationInterface";
import { brevoDailyCapacity } from "./brevoService";

const LOCK_MS = 5 * 60_000;
const PAUSE_WHEN_EXHAUSTED_MS = 30 * 60_000;

/** Broadcast emails per day. Default: 60% of the Brevo accounts' daily limit. */
export function broadcastEmailsPerDay(): number {
  const v = Number(process.env.BROADCAST_EMAILS_PER_DAY);
  return Number.isFinite(v) && v >= 0 && process.env.BROADCAST_EMAILS_PER_DAY !== undefined && process.env.BROADCAST_EMAILS_PER_DAY !== ""
    ? Math.floor(v)
    : Math.floor(brevoDailyCapacity() * 0.6);
}
export function broadcastEmailsPerMinute(): number {
  const v = Number(process.env.BROADCAST_EMAILS_PER_MIN ?? 10);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 10;
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

export class BroadcastService {
  private pausedUntil = 0;

  constructor(private db: PrismaClient) {}

  async create(input: { subject: string; content: string; type: NotificationTypes; sendEmail: boolean; createdBy?: string }) {
    return this.db.broadcastNotification.create({
      data: { ...input, emailDone: !input.sendEmail },
      select: { id: true, created_at: true, sendEmail: true },
    });
  }

  /** Latest broadcasts with email progress (developer view). */
  async list(limit = 20) {
    const [rows, recipients] = await Promise.all([
      this.db.broadcastNotification.findMany({ orderBy: { created_at: "desc" }, take: limit, omit: { content: true } as any }),
      this.db.user.count({ where: { is_verified: true } }),
    ]);
    return { recipients, broadcasts: rows.map(({ lockedUntil: _l, emailCursor: _c, ...r }: any) => r) };
  }

  /**
   * Broadcasts for a student's notification list, in the same shape as
   * userNotifications rows. Only those created after the account was.
   */
  async forStudent(studentId: string, limit = 50) {
    const profile = await this.db.studentProfile.findUnique({
      where: { id: studentId },
      select: { user: { select: { created_at: true } } },
    });
    if (!profile?.user) return [];
    const rows = await this.db.broadcastNotification.findMany({
      where: { created_at: { gte: profile.user.created_at } },
      orderBy: { created_at: "desc" },
      take: limit,
      select: { id: true, subject: true, content: true, type: true, created_at: true, sendEmail: true },
    });
    return rows.map((b) => ({
      id: b.id,
      subject: b.subject,
      content: b.content,
      studentId,
      created_at: b.created_at,
      sendingMedium: b.sendEmail ? ["Email"] : [],
      from: SendingPerson.Developer,
      to: SendingPerson.User,
      type: b.type,
    }));
  }

  /**
   * One round of broadcast emails (the email worker calls this every
   * minute). Sends up to the per-minute count for the oldest unfinished
   * broadcast, within today's cap. Returns how many were sent.
   */
  async sendDueEmails(emailService: INotificationService, now: Date = new Date()): Promise<number> {
    if (now.getTime() < this.pausedUntil) return 0;
    const b = await this.db.broadcastNotification.findFirst({
      where: { sendEmail: true, emailDone: false },
      orderBy: { created_at: "asc" },
    });
    if (!b) return 0;

    // Claim it so two worker replicas never send the same batch.
    const claimed = await this.db.broadcastNotification.updateMany({
      where: { id: b.id, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
      data: { lockedUntil: new Date(now.getTime() + LOCK_MS) },
    });
    if (claimed.count === 0) return 0;

    const today = utcDay(now);
    let sent = 0, failed = 0, cursor = b.emailCursor;
    try {
      const day = await this.db.broadcastNotification.aggregate({
        where: { emailDay: today },
        _sum: { emailSentToday: true },
      });
      const budget = Math.min(broadcastEmailsPerMinute(), broadcastEmailsPerDay() - (day._sum.emailSentToday ?? 0));
      if (budget <= 0) return 0;

      const users = await this.db.user.findMany({
        where: { is_verified: true, ...(cursor ? { id: { gt: cursor } } : {}) },
        orderBy: { id: "asc" },
        take: budget,
        select: { id: true, email: true },
      });
      if (users.length === 0) {
        await this.db.broadcastNotification.update({ where: { id: b.id }, data: { emailDone: true } });
        return 0;
      }

      for (const u of users) {
        const message = new NotificationBuilder()
          .setToEmail(u.email)
          .setSubject(b.subject)
          .setContent(b.content)
          .setType(b.type)
          .setFrom(SendingPerson.Developer)
          .setTo(SendingPerson.User)
          .build();
        try {
          await emailService.send(message);
          sent++;
        } catch (err: any) {
          const msg = String(err?.message ?? err);
          if (/exhausted/i.test(msg)) {
            // Quota used up: stop and leave this user for later.
            this.pausedUntil = now.getTime() + PAUSE_WHEN_EXHAUSTED_MS;
            break;
          }
          if (!/^Email Failed/i.test(msg)) break; // network etc.: retry next round
          failed++; // rejected by Brevo for this address: skip it
          console.error(`Broadcast ${b.id}: email to user ${u.id} rejected:`, msg);
        }
        cursor = u.id;
      }
      return sent;
    } finally {
      const sameDay = b.emailDay === today;
      await this.db.broadcastNotification.update({
        where: { id: b.id },
        data: {
          lockedUntil: null,
          emailCursor: cursor,
          emailSent: { increment: sent },
          emailFailed: { increment: failed },
          emailDay: today,
          emailSentToday: sameDay ? { increment: sent } : sent,
        },
      });
    }
  }
}

export const broadcastService = new BroadcastService(database);
