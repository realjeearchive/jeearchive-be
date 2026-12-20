// Plan step 8.3: error tracking with Sentry (free tier), only when SENTRY_DSN
// is set. Without it nothing is loaded and nothing changes.
//
// What is sent:
//   - crashes and unhandled promise rejections (Sentry's default handlers);
//   - every console.error line (the app's existing "this failed" logs, in
//     the API and the worker), grouped by message and at most once per
//     ERROR_REPORT_WINDOW_SEC (default 600) per message per process, so an
//     outage that logs on every request can't use up the free quota;
//   - alerts (queue depth, dead letters) via reportAlert().
// What is NOT sent: request bodies, cookies, headers, IPs, performance
// traces. Email addresses in messages are replaced by [email].
import { createRequire } from "module";

type Sentry = typeof import("@sentry/node");
let sentry: Sentry | null = null;

const WINDOW_MS = () => Number(process.env.ERROR_REPORT_WINDOW_SEC ?? 600) * 1000;
const MAX_PER_HOUR = 100;
const lastSent = new Map<string, number>();
let hourStart = 0;
let sentThisHour = 0;

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const scrub = (s: string) => s.replace(EMAIL, "[email]");

/** Group key: the message with ids, numbers and emails taken out. */
export function fingerprint(message: string): string {
  return scrub(message)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\d+/g, "<n>")
    .slice(0, 120);
}

/** True if this message may be sent now (per-message window + hourly cap). */
export function shouldSend(key: string, now = Date.now()): boolean {
  if (now - hourStart >= 3_600_000) {
    hourStart = now;
    sentThisHour = 0;
  }
  const last = lastSent.get(key);
  if (last !== undefined && now - last < WINDOW_MS()) return false;
  if (sentThisHour >= MAX_PER_HOUR) return false;
  lastSent.set(key, now);
  sentThisHour++;
  if (lastSent.size > 1000) lastSent.delete(lastSent.keys().next().value as string);
  return true;
}

export function errorTrackingEnabled() {
  return sentry !== null;
}

/**
 * Call once, right after logSetup, in each process. `service` = "api" or
 * "worker" (shown as the server name in Sentry).
 */
export function initErrorTracking(service: string) {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn || sentry) return;
  // Loaded only when configured: no memory or startup cost otherwise.
  sentry = createRequire(__filename)("@sentry/node") as Sentry;
  sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development",
    release: process.env.SENTRY_RELEASE || process.env.RAILWAY_GIT_COMMIT_SHA || undefined,
    serverName: service,
    // Collect nothing about users or requests.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    enableRuntimeChannelInjection: false, // errors only: no module patching
    beforeSend(event) {
      delete event.request; // no URL query, headers, cookies or body
      delete event.user;
      if (event.message) event.message = scrub(event.message);
      for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrub(ex.value);
      return event;
    },
    beforeBreadcrumb: () => null, // console/http breadcrumbs could carry user data
  });
  forwardConsoleErrors();
  console.info(`Error tracking on (Sentry, ${service}).`);
}

function forwardConsoleErrors() {
  const original = console.error;
  console.error = (...args: any[]) => {
    original(...args);
    try {
      const err = args.find((a) => a instanceof Error) as Error | undefined;
      const text = args
        .filter((a) => !(a instanceof Error))
        .map((a) => (typeof a === "string" ? a : a?.message ?? safeJson(a)))
        .join(" ")
        .trim();
      const message = text || err?.message || "console.error";
      const key = fingerprint(text || `${err?.name}: ${err?.message}`);
      if (!shouldSend(key)) return;
      sentry!.withScope((scope) => {
        scope.setFingerprint([key]);
        scope.setLevel("error");
        if (err) {
          scope.setExtra("log", scrub(message).slice(0, 500));
          sentry!.captureException(err);
        } else {
          sentry!.captureMessage(scrub(message).slice(0, 500));
        }
      });
    } catch {
      // never let reporting break logging
    }
  };
}

const safeJson = (v: unknown) => {
  try {
    return JSON.stringify(v)?.slice(0, 200) ?? String(v);
  } catch {
    return String(v);
  }
};

/** An operational alert (queue backlog, dead letters). Always logged. */
export function reportAlert(key: string, message: string, extra: Record<string, unknown> = {}) {
  console.warn(`ALERT ${message}`);
  if (!sentry) return;
  sentry.withScope((scope) => {
    scope.setFingerprint(["alert", key]);
    scope.setLevel("warning");
    scope.setTag("alert", key);
    for (const [k, v] of Object.entries(extra)) scope.setExtra(k, v);
    sentry!.captureMessage(`ALERT ${message}`);
  });
}

/** Sends what is queued (before the process exits). */
export async function flushErrorTracking(timeoutMs = 2000) {
  if (sentry) await sentry.flush(timeoutMs).catch(() => {});
}

/** Express error handler: last middleware. Logs (→ Sentry) and answers 500. */
export function expressErrorHandler(err: any, req: any, res: any, next: any) {
  if (res.headersSent) return next(err);
  console.error(`Unhandled error in ${req.method} ${req.route?.path ?? req.baseUrl ?? ""}:`, err);
  res.status(500).json({ success: false, message: "Something went wrong" });
}
