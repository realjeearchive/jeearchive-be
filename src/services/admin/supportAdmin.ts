// =================================================================
// services/admin/supportAdmin.ts
// The support inbox in the admin (phase 2): students' Help & Support
// messages, Open until marked Resolved, and replies. A reply is a
// notification to that student (bell, and email if asked), linked to the
// message it answers.
// =================================================================

import { NotificationTypes, Prisma, PrismaClient, SupportStatus } from "@prisma/client";
import { database } from "../../lib/database";
import { notificationSender, NotificationSender } from "../notificationSender";
import { AdminError, badRequest, notFound } from "./errors";

export const INBOX_MAX = 200;
export const STATUS_MAX_IDS = 200;
const PREVIEW_CHARS = 160;

const preview = (text: string) => (text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS).trimEnd()}…` : text);

export const SUPPORT_KIND_LABEL: Partial<Record<NotificationTypes, string>> = {
  TechnicalGlitch: "technical glitch",
  Review: "review",
};

function readStatus(v: unknown): SupportStatus {
  if (v === SupportStatus.Open || v === SupportStatus.Resolved) return v;
  throw badRequest("Status must be Open or Resolved.");
}

export class SupportAdminService {
  constructor(
    private db: PrismaClient,
    private sender: Pick<NotificationSender, "sendToStudent"> = notificationSender,
  ) {}

  /** Newest first. status: Open (default), Resolved or all; q searches the text, name and email. */
  async list(opts: { status?: unknown; q?: unknown } = {}) {
    const status = opts.status === "all" ? null : opts.status === undefined || opts.status === "" ? SupportStatus.Open : readStatus(opts.status);
    const q = typeof opts.q === "string" ? opts.q.trim() : "";
    const where: Prisma.supportMessageWhereInput = {
      ...(status ? { status } : {}),
      ...(q ? { OR: [{ content: { contains: q } }, { student: { user: { OR: [{ name: { contains: q } }, { email: { contains: q } }] } } }] } : {}),
    };
    const [rows, counts] = await Promise.all([
      this.db.supportMessage.findMany({
        where,
        orderBy: { created_at: "desc" },
        take: INBOX_MAX,
        select: {
          id: true, type: true, content: true, status: true, created_at: true, resolvedAt: true,
          student: { select: { id: true, user: { select: { name: true, email: true } } } },
          _count: { select: { replies: true } },
        },
      }),
      this.db.supportMessage.groupBy({ by: ["status"], _count: { _all: true } }),
    ]);
    const count = (s: SupportStatus) => counts.find((c) => c.status === s)?._count._all ?? 0;
    return {
      messages: rows.map(({ content, student, _count, ...m }) => ({
        ...m,
        preview: preview(content),
        student: { studentId: student.id, name: student.user?.name ?? null, email: student.user?.email ?? null },
        replies: _count.replies,
      })),
      counts: { open: count(SupportStatus.Open), resolved: count(SupportStatus.Resolved) },
      limit: INBOX_MAX,
    };
  }

  /** One message: the student, the replies sent, and their other messages. */
  async get(id: string) {
    const m = await this.db.supportMessage.findUnique({
      where: { id },
      include: {
        student: { select: { id: true, class: true, user: { select: { name: true, email: true, created_at: true } } } },
        replies: { orderBy: { created_at: "asc" }, select: { id: true, subject: true, content: true, created_at: true, sendingMedium: true } },
      },
    });
    if (!m) throw notFound("Message");
    const [others, resolvedBy] = await Promise.all([
      this.db.supportMessage.findMany({
        where: { studentId: m.studentId, id: { not: m.id } },
        orderBy: { created_at: "desc" },
        take: 10,
        select: { id: true, type: true, status: true, created_at: true, content: true },
      }),
      m.resolvedBy ? this.db.user.findUnique({ where: { id: m.resolvedBy }, select: { name: true } }) : null,
    ]);
    const { student, replies, subject: _subject, resolvedBy: _by, ...rest } = m;
    return {
      ...rest,
      resolvedBy: resolvedBy?.name ?? null,
      student: {
        studentId: student.id, name: student.user?.name ?? null, email: student.user?.email ?? null,
        class: student.class, joined: student.user?.created_at ?? null,
      },
      replies: replies.map(({ sendingMedium, ...r }) => ({ ...r, emailed: Array.isArray(sendingMedium) && sendingMedium.includes("Email") })),
      others: others.map(({ content, ...o }) => ({ ...o, preview: preview(content) })),
    };
  }

  /** Marks messages Open or Resolved. Returns how many changed. */
  async setStatus(body: any, by: string) {
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.filter((x: unknown) => typeof x === "string" && x))] as string[] : [];
    if (ids.length === 0) throw badRequest("Pick at least one message.");
    if (ids.length > STATUS_MAX_IDS) throw badRequest(`At most ${STATUS_MAX_IDS} messages at a time.`);
    const status = readStatus(body?.status);
    const r = await this.db.supportMessage.updateMany({
      where: { id: { in: ids }, status: { not: status } },
      data: status === SupportStatus.Resolved ? { status, resolvedAt: new Date(), resolvedBy: by } : { status, resolvedAt: null, resolvedBy: null },
    });
    return { status, updated: r.count, asked: ids.length };
  }

  /**
   * body: { content, subject?, sendEmail? (default true), link?, resolve? (default true) }
   * Sends the student a notification and links it to the message.
   */
  async reply(id: string, body: any, by: string) {
    const m = await this.db.supportMessage.findUnique({ where: { id }, select: { id: true, studentId: true, type: true, status: true } });
    if (!m) throw notFound("Message");
    const kind = SUPPORT_KIND_LABEL[m.type] ?? "message";
    const subject = typeof body?.subject === "string" && body.subject.trim() ? body.subject : `Reply to your ${kind}`;

    const sent = await this.sender.sendToStudent({
      studentId: m.studentId,
      subject,
      content: body?.content,
      type: NotificationTypes.Update,
      sendEmail: body?.sendEmail,
      link: body?.link,
    });
    if (!sent.ok) throw new AdminError(sent.status, sent.message, "BAD_REQUEST");

    await this.db.userNotifications.update({ where: { id: sent.id }, data: { supportMessageId: m.id } });
    let status = m.status;
    if (body?.resolve !== false && m.status !== SupportStatus.Resolved) {
      await this.db.supportMessage.update({ where: { id: m.id }, data: { status: SupportStatus.Resolved, resolvedAt: new Date(), resolvedBy: by } });
      status = SupportStatus.Resolved;
    }
    return { notificationId: sent.id, emailQueued: sent.emailQueued, status, studentId: m.studentId };
  }
}

export const supportAdmin = new SupportAdminService(database);
