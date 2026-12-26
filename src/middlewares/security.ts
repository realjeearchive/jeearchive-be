// Request-size limits and security headers (plan step 2.7).
import express from "express";

// Normal requests (autosave, submit, login…) are a few KB. 1 MB leaves a
// wide margin; anything bigger is refused before it is read into memory.
export const SMALL_BODY_LIMIT = "1mb";
// Question/paper uploads carry HTML + images. Only these routes accept it,
// and only after the Developer check (see routes/question.ts).
export const UPLOAD_BODY_LIMIT = "50mb";
export const LARGE_BODY_PATHS = new Set(["/api/admin/papers/validate"]);
// The old upload routes, switched off (routes/question.ts): answered with
// 410 without reading the body, so a whole paper sent to them gets that
// answer rather than "too large".
export const RETIRED_UPLOAD_PATHS = new Set(["/api/question/create", "/api/question/uploadingPaper"]);
// Admin batch save: /api/admin/papers/<id>/questions/batch (phase 1).
const LARGE_BODY_PATTERN = /^\/api\/admin\/papers\/[^/]+\/questions\/batch$/;

export const isLargeBodyPath = (path: string) => LARGE_BODY_PATHS.has(path) || LARGE_BODY_PATTERN.test(path);

const smallJson = express.json({ limit: SMALL_BODY_LIMIT });
const smallForm = express.urlencoded({ limit: SMALL_BODY_LIMIT, extended: true });

/** Global body parsing: 1 MB, except the upload routes (parsed later, after auth). */
export function bodyParsers(req: any, res: any, next: any) {
  if (isLargeBodyPath(req.path) || RETIRED_UPLOAD_PATHS.has(req.path)) return next();
  smallJson(req, res, (err?: any) => (err ? next(err) : smallForm(req, res, next)));
}

/** For the upload routes, after authMiddleware + developerRoleMiddleware. */
export const uploadBodyParsers = [
  express.json({ limit: UPLOAD_BODY_LIMIT }),
  express.urlencoded({ limit: UPLOAD_BODY_LIMIT, extended: true }),
];

/**
 * The headers helmet() would set that matter for a JSON API, without the
 * dependency: no MIME sniffing, no framing, no referrer, HTTPS only.
 */
export function securityHeaders(_req: any, res: any, next: any) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  }
  next();
}

/** Body too large / bad JSON → clean 413 / 400 instead of an HTML stack page. */
export function bodyErrorHandler(err: any, _req: any, res: any, next: any) {
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Request is too large" });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, message: "Request body is not valid JSON" });
  }
  return next(err);
}
