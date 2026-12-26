// =================================================================
// utils/notificationText.ts
// Notification text is plain text everywhere: the bell shows it as text,
// and emails escape it. Before, email content went into the HTML template
// as-is, so a student's support message could put links or HTML into the
// support inbox, and HTML written for an email showed as tags in the bell.
// =================================================================

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** Plain text → safe HTML for an email body (line breaks kept). */
export function textToEmailHtml(text: string): string {
  return escapeHtml(text).replace(/\r\n|\r|\n/g, "<br>");
}

export const MAX_LINK_LENGTH = 500;

/**
 * A notification's link must be a path on this site, e.g. "/dashboard" or
 * "/analytics/tests/<id>", never another site: a notification must not be
 * a way to send students to a phishing page.
 * Returns the trimmed path, null for no link, or undefined if invalid.
 */
export function normaliseLink(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return undefined;
  const link = raw.trim();
  if (!link) return null;
  if (link.length > MAX_LINK_LENGTH) return undefined;
  if (!/^\/(?![/\\])[A-Za-z0-9\-._~/?#&=%+:@]*$/.test(link)) return undefined;
  return link;
}

/** Where email buttons point: the site plus the notification's link. */
export function siteUrl(path: string, base = process.env.SITE_URL || "https://jeearchive.com"): string {
  return base.replace(/\/+$/, "") + path;
}
