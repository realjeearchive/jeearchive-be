// =================================================================
// config/cors.ts
// Which websites may call this API from a browser (plan step 2.2).
//
// Before: every origin was allowed *with credentials*, so any website a
// logged-in student visited could call GET /api/auth/refershToken with
// their refresh cookie and read a fresh access token (account takeover).
// =================================================================

import { CorsOptions } from "cors";
import ApiError from "../utils/ApiError";

const PRODUCTION_ORIGINS = ["https://jeearchive.com", "https://www.jeearchive.com"];
// Student site (Next.js, :3000) and admin panel (Vite, :5173) in development.
const DEV_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000", "http://localhost:5173", "http://127.0.0.1:5173"];

/** Exact origins (scheme + host + port). Extra ones: ALLOWED_ORIGINS=a,b */
export function allowedOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const extra = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const dev = env.NODE_ENV === "production" ? [] : DEV_ORIGINS;
  return new Set([...PRODUCTION_ORIGINS, ...dev, ...extra]);
}

const ALLOWED = allowedOrigins();

export const isAllowedOrigin = (origin: string | undefined) => !!origin && ALLOWED.has(origin);

export const corsOptions: CorsOptions = {
  origin: (origin, callback) => {
    // No Origin header: not a cross-site browser call (curl, server to
    // server, same-origin navigation). CORS has nothing to protect there.
    if (!origin) return callback(null, true);
    // Unknown site: answer without CORS headers, so the browser blocks
    // reading the response and never sends a preflighted request.
    callback(null, ALLOWED.has(origin));
  },
  credentials: true,
  optionsSuccessStatus: 200,
  // Browsers re-ask with an OPTIONS request before most API calls. Let them
  // remember the answer for 2 h (Chrome's maximum) instead of 5 s: far
  // fewer requests hitting the server.
  maxAge: 7200,
  // Lets the website read "is there a next page" on GET /question/get (step 4.4).
  exposedHeaders: ["X-Has-More"],
};

/**
 * For routes that act on the refresh *cookie* (refresh, logout): refuse
 * requests started by another website. Browsers send `Origin` on
 * cross-origin requests and `Sec-Fetch-Site` on all modern ones; either
 * one pointing at a foreign site is enough to refuse.
 */
export function requireOwnSite(req: any, res: any, next: any) {
  const origin: string | undefined = req.headers.origin;
  const fetchSite: string | undefined = req.headers["sec-fetch-site"];

  if (origin && !ALLOWED.has(origin)) {
    return res.status(403).json(new ApiError("Request from a website that is not allowed"));
  }
  // No Origin (e.g. a top-level link or <img>): fall back to Sec-Fetch-Site.
  if (!origin && fetchSite === "cross-site") {
    return res.status(403).json(new ApiError("Cross-site request refused"));
  }
  return next();
}

/** POST refresh/logout must carry X-Requested-With (any value): forces a preflight. */
export const requireAjaxHeader = (req: any, res: any, next: any) =>
  req.headers["x-requested-with"]
    ? next()
    : res.status(400).json(new ApiError("X-Requested-With header is required"));
