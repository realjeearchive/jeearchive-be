// =================================================================
// controllers/adminCommsController.ts
// /api/admin notifications, support inbox and banner (phase 2). Thin:
// the work lives in services/admin/*. The audit log gets a short summary
// of each change (never a message's full text).
// =================================================================

import { audit, handle, skipAudit } from "./adminHttp";
import { notificationAdmin } from "../services/admin/notificationAdmin";
import { supportAdmin } from "../services/admin/supportAdmin";
import { bannerAdmin } from "../services/admin/bannerAdmin";

const short = (text: unknown, n = 80) => (typeof text === "string" ? text.trim().slice(0, n) : null);

export const adminCommsController = {
  // ── notifications ───────────────────────────────────────────────
  listNotifications: handle(async () => ({ message: "Notifications", data: await notificationAdmin.list() })),

  getNotification: handle(async (req) => ({ message: "Notification", data: await notificationAdmin.get(req.params.id) })),

  sendNotification: handle(async (req, res) => {
    const sent = await notificationAdmin.send(req.body, req.user);
    audit(res, sent.id, { audience: sent.kind, studentId: sent.studentId, subject: short(req.body?.subject), email: sent.sendEmail });
    return {
      status: 201,
      message: sent.kind === "everyone" ? "Sent to everyone" : "Sent to the student",
      data: sent,
    };
  }),

  deleteNotification: handle(async (req, res) => {
    const removed = await notificationAdmin.remove(req.params.id);
    audit(res, req.params.id, { audience: removed.kind, subject: short(removed.subject), emailsSent: removed.emailsSent, stoppedEmails: removed.stoppedEmails });
    return { message: "Notification removed", data: removed };
  }),

  previewNotification: handle(async (req, res) => {
    skipAudit(res); // changes nothing
    return { message: "Email preview", data: notificationAdmin.preview(req.body) };
  }),

  findStudents: handle(async (req) => ({ message: "Students", data: await notificationAdmin.findStudents(req.query.q) })),

  // ── support ─────────────────────────────────────────────────────
  listSupport: handle(async (req) => ({
    message: "Support messages",
    data: await supportAdmin.list({ status: req.query.status, q: req.query.q }),
  })),

  getSupport: handle(async (req) => ({ message: "Support message", data: await supportAdmin.get(req.params.id) })),

  setSupportStatus: handle(async (req, res) => {
    const r = await supportAdmin.setStatus(req.body, req.user);
    audit(res, r.asked === 1 ? req.body.ids[0] : null, { status: r.status, updated: r.updated, asked: r.asked });
    return { message: r.status === "Resolved" ? "Marked resolved" : "Marked open", data: r };
  }),

  replySupport: handle(async (req, res) => {
    const r = await supportAdmin.reply(req.params.id, req.body, req.user);
    audit(res, req.params.id, { notificationId: r.notificationId, studentId: r.studentId, email: r.emailQueued, status: r.status });
    return { status: 201, message: "Reply sent", data: r };
  }),

  // ── banner ──────────────────────────────────────────────────────
  getBanner: handle(async () => ({ message: "Banner", data: await bannerAdmin.get() })),

  saveBanner: handle(async (req, res) => {
    const r = await bannerAdmin.save(req.body);
    audit(res, r.banner?.id ?? null, {
      type: r.banner?.type, reason: short(r.banner?.reason, 120), startTime: r.banner?.startTime, endTime: r.banner?.endTime,
      isNew: r.isNew, previous: r.previous ? short(r.previous.reason, 120) : null,
    });
    return { message: r.isNew ? "Banner saved" : "Banner updated", data: r };
  }),

  endBanner: handle(async (_req, res) => {
    const b = await bannerAdmin.end();
    audit(res, b?.id ?? null, { reason: short(b?.reason, 120) });
    return { message: "Banner switched off", data: b };
  }),
};
