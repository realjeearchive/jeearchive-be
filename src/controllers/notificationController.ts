import { NotificationTypes } from "@prisma/client";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { encryptPayload } from "../utils/encryption";
import { broadcastService } from "../services/broadcastService";
import { Cursor, MARK_READ_MAX, notificationInbox } from "../services/notificationInbox";
import { notificationSender } from "../services/notificationSender";
import { validateNotification } from "../utils/notificationFields";
import { supportService } from "../services/supportService";

// Errors are logged here and answered with a plain message: ApiError(msg,
// err) would put the raw error (Prisma internals) in the response.
const failed = (res: any, message: string, err: any) => {
    console.error(`${message}:`, err?.message ?? err);
    return res.status(500).json(new ApiError(message));
};

/** ?before=<created_at ISO>&beforeId=<id> → cursor; undefined if absent; null if malformed. */
function parseCursor(q: any): Cursor | undefined | null {
    if (q?.before === undefined && q?.beforeId === undefined) return undefined;
    const at = new Date(String(q.before));
    const id = String(q.beforeId ?? "");
    if (Number.isNaN(at.getTime()) || !id || id.length > 64) return null;
    return { at, id };
}

class NotificationController {

    // ── Developer: send ────────────────────────────────────────────────

    // To one student. Body: { email or studentId, subject, content,
    // type?, sendEmail? (default true), link? }. Saved first, then the email
    // is queued; 201 even if queuing the email failed (see emailQueued).
    public sendingEmailParticularUser = async (req: any, res: any) => {
        try {
            const r = await notificationSender.sendToStudent(req.body);
            if (!r.ok) return res.status(r.status).json(new ApiError(r.message));
            return res.status(201).json(new ApiResponse(
                r.emailQueued || req.body?.sendEmail === false
                    ? "Notification sent"
                    : "Notification saved, but the email could not be queued",
                r,
            ));
        } catch (err: any) {
            return failed(res, "Notification not sent", err);
        }
    }

    // Announcement to all students (step 3.6): stores one broadcast row and
    // returns 202. The email worker sends the emails under a daily cap.
    public sendingEmailToAllUser = async (req: any, res: any) => {
        try {
            const v = validateNotification(req.body, { subjectMax: 255, defaultType: NotificationTypes.Announcement });
            if (!v.ok) return res.status(v.status).json(new ApiError(v.message));
            const broadcast = await broadcastService.create({ ...v.value, createdBy: req.accountId ?? req.user });
            return res.status(202).json(
                new ApiResponse(
                    v.value.sendEmail
                        ? "Announcement saved. Emails are sent in the background (see GET /api/notification/broadcasts)."
                        : "Announcement saved (no email).",
                    broadcast,
                ),
            );
        } catch (err: any) {
            return failed(res, "Announcement not saved", err);
        }
    }

    // Developer view of announcements and their email progress.
    public listBroadcasts = async (_req: any, res: any) => {
        try {
            return res.status(200).json(new ApiResponse("Announcements", await broadcastService.list()));
        } catch (err: any) {
            return failed(res, "Error listing announcements", err);
        }
    }

    // ── Student: the bell ──────────────────────────────────────────────

    // Newest first, each with isRead. ?limit=20&before=<created_at>&beforeId=<id>
    // for the next page ("load more"). Without ?limit: the latest 50.
    public getEmailsOfUser = async (req: any, res: any) => {
        try {
            const before = parseCursor(req.query);
            if (before === null) return res.status(400).json(new ApiError("Invalid before / beforeId"));
            const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
            if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
                return res.status(400).json(new ApiError("Invalid limit"));
            }
            const items = await notificationInbox.list(req.user, { limit, before });
            return res.status(200).json(new ApiResponse("User All Notifications", encryptPayload(items)));
        } catch (err: any) {
            return failed(res, "Error in getting the notifications", err);
        }
    }

    // The bell's badge. Polled by the frontend; cached in Redis.
    public unreadCount = async (req: any, res: any) => {
        try {
            return res.status(200).json(new ApiResponse("Unread notifications", { count: await notificationInbox.unreadCount(req.user) }));
        } catch (err: any) {
            return failed(res, "Error counting notifications", err);
        }
    }

    // Body: { ids: string[] } (max 100).
    public markRead = async (req: any, res: any) => {
        try {
            const ids = req.body?.ids;
            if (!Array.isArray(ids) || ids.length === 0 || ids.length > MARK_READ_MAX || !ids.every((i) => typeof i === "string" && i.length <= 64)) {
                return res.status(400).json(new ApiError(`ids must be a list of 1-${MARK_READ_MAX} notification ids`));
            }
            const marked = await notificationInbox.markRead(req.user, ids);
            return res.status(200).json(new ApiResponse("Marked as read", { marked }));
        } catch (err: any) {
            return failed(res, "Error marking notifications as read", err);
        }
    }

    public markAllRead = async (req: any, res: any) => {
        try {
            await notificationInbox.markAllRead(req.user);
            return res.status(200).json(new ApiResponse("All marked as read", { count: 0 }));
        } catch (err: any) {
            return failed(res, "Error marking notifications as read", err);
        }
    }

    // ── Help & Support ─────────────────────────────────────────────────

    public emailToSupport = async (req: any, res: any) => {
        try {
            const r = await supportService.submit(req.user, req.body);
            if (!r.ok) return res.status(r.status).json(new ApiError(r.message));
            // The message is saved even if its email couldn't be queued.
            return res.status(200).json(new ApiResponse("Email Sent Successfully"));
        } catch (err: any) {
            return failed(res, "Email Is Not Sended", err);
        }
    }

    // Developer views of support messages.
    public gettingEmailFromTheAllTheUser = async (_req: any, res: any) => {
        try {
            return res.status(200).json(new ApiResponse("All Notifications From The User's", await supportService.listAll()));
        } catch (err: any) {
            return failed(res, "Error in getting the support messages", err);
        }
    }

    public gettingEmailFromTheParticularUser = async (req: any, res: any) => {
        try {
            const { studentId } = req.body ?? {};
            if (typeof studentId !== "string" || !studentId) return res.status(400).json(new ApiError("studentId is required"));
            return res.status(200).json(new ApiResponse(
                `All Notifications From Particular  User having studentId - ${studentId}`,
                await supportService.listForStudent(studentId),
            ));
        } catch (err: any) {
            return failed(res, "Error in getting the support messages", err);
        }
    }
}

export const notificationController = new NotificationController();
