// =================================================================
// services/notificationSender.ts
// A developer sending a notification to one student.
//
// Before, the request took the email address and the studentId as two
// separate fields (nothing checked they were the same person), sent the
// email through Brevo inside the request, and only then saved the bell
// entry. So a Brevo failure meant no notification; a wrong studentId meant
// the email went out but the request failed (and a retry emailed again);
// a missing field saved nothing but still answered "Message is Sended".
//
// Now: the student is looked up here, the notification is saved first
// (it's what the bell shows), and the email is queued for the email worker.
// =================================================================

import { NotificationTypes, PrismaClient, SendingPerson } from "@prisma/client";
import { database } from "../lib/database";
import { NotificationBuilder } from "../interfaces/notificationBuilder";
import { emailProducer } from "../rabbitmq/producers/email-producer";
import { Invalid, validateNotification } from "../utils/notificationFields";
import { notificationInbox } from "./notificationInbox";

type Recipient = { studentId: string; email: string };

export class NotificationSender {
  constructor(
    private db: PrismaClient,
    private queueEmail: (m: ReturnType<NotificationBuilder["build"]>) => Promise<unknown> = (m) => emailProducer.send(m),
  ) {}

  /** The student by email and/or studentId. Both given → they must be the same account. */
  async findRecipient(email?: string, studentId?: string): Promise<Recipient | Invalid> {
    const byEmail = email
      ? await this.db.user.findUnique({ where: { email }, select: { email: true, student_profile: { select: { id: true } } } })
      : null;
    if (email && !byEmail?.student_profile) return { ok: false, status: 404, message: "No student with that email" };

    if (studentId) {
      const profile = await this.db.studentProfile.findUnique({
        where: { id: studentId },
        select: { id: true, user: { select: { email: true } } },
      });
      if (!profile?.user) return { ok: false, status: 404, message: "No student with that studentId" };
      if (byEmail && byEmail.student_profile!.id !== profile.id) {
        return { ok: false, status: 400, message: "email and studentId belong to different accounts" };
      }
      return { studentId: profile.id, email: profile.user.email };
    }
    return { studentId: byEmail!.student_profile!.id, email: byEmail!.email };
  }

  /**
   * body: { email or studentId (also the old names `to` / `student_Id`),
   *         subject, content, type?, sendEmail? (default true), link? }
   */
  async sendToStudent(body: any): Promise<
    { ok: true; id: string; created_at: Date; studentId: string; emailQueued: boolean } | Invalid
  > {
    const fields = validateNotification(body, { subjectMax: 191, defaultType: NotificationTypes.Update });
    if (!fields.ok) return fields;
    const { subject, content, type, sendEmail, link } = fields.value;

    const rawEmail = body?.email ?? body?.to;
    const rawId = body?.studentId ?? body?.student_Id;
    const email = typeof rawEmail === "string" && rawEmail.trim() ? rawEmail.trim() : undefined;
    const studentId = typeof rawId === "string" && rawId.trim() ? rawId.trim() : undefined;
    if (!email && !studentId) return { ok: false, status: 400, message: "email or studentId is required" };

    const recipient = await this.findRecipient(email, studentId);
    if ("ok" in recipient) return recipient;

    const row = await this.db.userNotifications.create({
      data: {
        studentId: recipient.studentId,
        from: SendingPerson.Developer,
        to: SendingPerson.User,
        subject,
        content,
        type,
        link,
        sendingMedium: sendEmail ? ["Email"] : [],
      },
      select: { id: true, created_at: true },
    });
    await notificationInbox.studentChanged(recipient.studentId);

    let emailQueued = false;
    if (sendEmail) {
      try {
        // No studentId on the message: the email worker would save a second copy.
        await this.queueEmail(
          new NotificationBuilder()
            .setToEmail(recipient.email)
            .setSubject(subject)
            .setContent(content)
            .setType(type)
            .setFrom(SendingPerson.Developer)
            .setTo(SendingPerson.User)
            .setLink(link)
            .build(),
        );
        emailQueued = true;
      } catch (err: any) {
        console.error(`Notification ${row.id}: email not queued:`, err?.message ?? err);
      }
    }
    return { ok: true, id: row.id, created_at: row.created_at, studentId: recipient.studentId, emailQueued };
  }
}

export const notificationSender = new NotificationSender(database);
