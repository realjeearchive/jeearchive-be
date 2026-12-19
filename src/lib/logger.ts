// Plan step 4.6: log levels without a new dependency.
//
// LOG_LEVEL = debug | info | warn | error
//   default: "info" when NODE_ENV=production, otherwise "debug".
//
// installConsoleLevels() (called first thing by the API and every worker)
// makes console.log / console.debug "debug" level: in production they print
// nothing, so per-request chatter (cache hit/miss, "queued", per-submit
// traces) no longer costs CPU and log quota. console.info / warn / error
// keep printing (startup, connection changes, failures).
//
// logRequest() prints one line per HTTP request: method, route pattern
// (ids are never in it), status, ms and a short hash of the user id. In
// production it is a JSON line, which Railway shows as structured fields.
import { createHash } from "crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const isProduction = () => process.env.NODE_ENV === "production";

/** Read on every call (cheap), so a .env loaded after this file still counts. */
export function currentLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL ?? "").toLowerCase();
  if (raw in ORDER) return raw as LogLevel;
  return isProduction() ? "info" : "debug";
}

export function levelEnabled(level: LogLevel): boolean {
  return ORDER[level] >= ORDER[currentLevel()];
}

let installed = false;
export function installConsoleLevels() {
  if (installed) return;
  installed = true;
  const original = {
    log: console.log.bind(console),
    debug: console.debug.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  console.log = (...args: any[]) => { if (levelEnabled("debug")) original.log(...args); };
  console.debug = (...args: any[]) => { if (levelEnabled("debug")) original.debug(...args); };
  console.info = (...args: any[]) => { if (levelEnabled("info")) original.info(...args); };
  console.warn = (...args: any[]) => { if (levelEnabled("warn")) original.warn(...args); };
  console.error = (...args: any[]) => { if (levelEnabled("error")) original.error(...args); };
}

/** First 12 hex chars of sha256(userId): lets you follow one user without logging the id. */
export function userTag(userId: unknown): string | undefined {
  if (typeof userId !== "string" || !userId) return undefined;
  return createHash("sha256").update(userId).digest("hex").slice(0, 12);
}

const SKIP = /^(GET|HEAD) \/(health|ready)$/;

/** Called once per finished HTTP request (from httpMetricsMiddleware). */
export function logRequest(route: string, status: number, ms: number, userId: unknown) {
  if (SKIP.test(route)) return; // platform health checks every few seconds
  const level: LogLevel = status >= 500 ? "error" : "info";
  if (!levelEnabled(level)) return;
  const space = route.indexOf(" ");
  const method = route.slice(0, space);
  const path = route.slice(space + 1);
  const user = userTag(userId);
  const rounded = Math.round(ms * 10) / 10;
  const out = level === "error" ? console.error : console.info;
  if (isProduction()) {
    out(JSON.stringify({ level, msg: "request", method, route: path, status, ms: rounded, ...(user ? { user } : {}) }));
  } else {
    out(`${method} ${path} ${status} ${rounded}ms${user ? ` user=${user}` : ""}`);
  }
}
