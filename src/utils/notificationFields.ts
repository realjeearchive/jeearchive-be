// Checks the fields every kind of notification shares (no database here,
// so unit tests can import it).
import { NotificationTypes } from "@prisma/client";
import { normaliseLink } from "./notificationText";

export const CONTENT_MAX = 100_000;
/** Kinds a notification can be. VerificationEmail / ForgotPassword are only for login emails. */
export const NOTIFICATION_KINDS: NotificationTypes[] = [
  NotificationTypes.Announcement,
  NotificationTypes.Update,
  NotificationTypes.TechnicalGlitch,
  NotificationTypes.Review,
];

export type Invalid = { ok: false; status: 400 | 404; message: string };
export interface NotificationFields {
  subject: string;
  content: string;
  type: NotificationTypes;
  sendEmail: boolean;
  link: string | null;
}

/** Checks the fields both kinds of notification share. */
export function validateNotification(
  body: any,
  opts: { subjectMax: number; defaultType: NotificationTypes },
): { ok: true; value: NotificationFields } | Invalid {
  const { subject, content } = body ?? {};
  const type = body?.type ?? opts.defaultType;
  if (typeof subject !== "string" || !subject.trim() || subject.trim().length > opts.subjectMax) {
    return { ok: false, status: 400, message: `subject is required (max ${opts.subjectMax} characters)` };
  }
  if (typeof content !== "string" || !content.trim() || content.length > CONTENT_MAX) {
    return { ok: false, status: 400, message: "content is required (max 100,000 characters)" };
  }
  if (!NOTIFICATION_KINDS.includes(type)) {
    return { ok: false, status: 400, message: `type must be one of ${NOTIFICATION_KINDS.join(", ")}` };
  }
  if (body?.sendEmail !== undefined && typeof body.sendEmail !== "boolean") {
    return { ok: false, status: 400, message: "sendEmail must be true or false" };
  }
  const link = normaliseLink(body?.link);
  if (link === undefined) {
    return { ok: false, status: 400, message: "link must be a path on this site, like /dashboard" };
  }
  return { ok: true, value: { subject: subject.trim(), content, type, sendEmail: body?.sendEmail !== false, link } };
}
