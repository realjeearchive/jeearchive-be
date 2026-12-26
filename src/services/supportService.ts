// =================================================================
// services/supportService.ts
// Help & Support messages from students.
//
// Before, they were stored in userNotifications (from = User) next to the
// notifications students receive, and only when the email to the support
// inbox had gone out. The developer view returned each student's whole
// user row, password hash included. Nothing limited how many a student
// could send, and every one is an email from the Brevo quota that OTP
// emails need (the route now has a rate limit).
// =================================================================

import { NotificationTypes, PrismaClient, SendingPerson } from "@prisma/client";
import { database } from "../lib/database";
import { NotificationBuilder } from "../interfaces/notificationBuilder";
import { emailProducer } from "../rabbitmq/producers/email-producer";

export const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "techjeearchive@gmail.com";
export const SUPPORT_CONTENT_MAX = 5_000;
export const SUPPORT_KINDS: NotificationTypes[] = [NotificationTypes.TechnicalGlitch, NotificationTypes.Review];
const LIST_MAX = 200;

const KIND_LABEL: Partial<Record<NotificationTypes, string>> = {
  TechnicalGlitch: "Technical glitch",
  Review: "Review",
};

/** What the developer views return about a student (no password hash, tokens etc.). */
const STUDENT_FIELDS = {
  id: true,
  class: true,
  phone: true,
  phone_country_code: true,
  user: { select: { id: true, name: true, email: true } },
} as const;

const studentJson = (s: any) => s && { ...s, phone: s.phone != null ? s.phone.toString() : null };

type Invalid = { ok: false; status: 400 | 404; message: string };

export class SupportService {
  constructor(
    private db: PrismaClient,
    private queueEmail: (m: ReturnType<NotificationBuilder["build"]>) => Promise<unknown> = (m) => emailProducer.send(m),
  ) {}

  async submit(studentId: string, body: any): Promise<{ ok: true; id: string; emailQueued: boolean } | Invalid> {
    const { content, type } = body ?? {};
    if (!SUPPORT_KINDS.includes(type)) return { ok: false, status: 400, message: "Invalid notification type provided" };
    if (typeof content !== "string" || !content.trim() || content.length > SUPPORT_CONTENT_MAX) {
      return { ok: false, status: 400, message: `Please write your message (max ${SUPPORT_CONTENT_MAX.toLocaleString("en-IN")} characters)` };
    }
    const student = await this.db.studentProfile.findUnique({ where: { id: studentId }, select: STUDENT_FIELDS });
    if (!student?.user) return { ok: false, status: 404, message: "Student not found" };

    const subject = `${KIND_LABEL[type as NotificationTypes] ?? type} from ${student.user.name} (student ${student.id}, ${student.user.email})`.slice(0, 500);
    const row = await this.db.supportMessage.create({
      data: { studentId, type, subject, content: content.trim() },
      select: { id: true },
    });

    let emailQueued = false;
    try {
      // No studentId on the message: the email worker would store a copy.
      await this.queueEmail(
        new NotificationBuilder()
          .setToEmail(SUPPORT_EMAIL)
          .setSubject(subject)
          .setContent(content.trim())
          .setType(type)
          .setFrom(SendingPerson.User)
          .setTo(SendingPerson.Developer)
          .build(),
      );
      emailQueued = true;
      await this.db.supportMessage.update({ where: { id: row.id }, data: { emailQueued: true } });
    } catch (err: any) {
      console.error(`Support message ${row.id}: email not queued:`, err?.message ?? err);
    }
    return { ok: true, id: row.id, emailQueued };
  }

  /** Latest messages grouped by student (developer view; same shape as before). */
  async listAll() {
    const rows = await this.db.supportMessage.findMany({
      orderBy: { created_at: "desc" },
      take: LIST_MAX,
      include: { student: { select: STUDENT_FIELDS } },
    });
    const byStudent = new Map<string, { user: any; notifications: any[] }>();
    for (const { student, ...message } of rows) {
      if (!byStudent.has(message.studentId)) byStudent.set(message.studentId, { user: studentJson(student), notifications: [] });
      byStudent.get(message.studentId)!.notifications.push(message);
    }
    return Array.from(byStudent.values());
  }

  /** One student's messages (developer view; same shape as before). */
  async listForStudent(studentId: string) {
    const [student, messages] = await Promise.all([
      this.db.studentProfile.findUnique({ where: { id: studentId }, select: STUDENT_FIELDS }),
      this.db.supportMessage.findMany({ where: { studentId }, orderBy: { created_at: "desc" }, take: LIST_MAX }),
    ]);
    return { userInformation: studentJson(student), allNotificationsOfUser: messages };
  }

  /** A support email queued by an older API version, that still carries studentId (email worker). */
  async storeFromQueue(m: { studentId: string; type: NotificationTypes; subject: string; content: string }) {
    await this.db.supportMessage.create({ data: { ...m, subject: m.subject.slice(0, 500), emailQueued: true } });
  }
}

export const supportService = new SupportService(database);
