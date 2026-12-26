// =================================================================
// middlewares/admin.ts
// Guards for /api/admin (after authMiddleware + developerRoleMiddleware).
// =================================================================

import ApiError from "../utils/ApiError";
import { adminAudit } from "../services/adminAudit";

/**
 * Admin routes need an access token from the admin login, which checked the
 * 2-step code. A Developer token from the normal login isn't enough.
 */
export const requireAdminMfa = (req: any, res: any, next: any) => {
  if (req.mfa === true) return next();
  return res
    .status(403)
    .json(new ApiError("Sign in to the admin with your 2-step code.", { code: "MFA_REQUIRED" }));
};

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Records every change (any method but GET/HEAD/OPTIONS) once the response
 * is sent. A handler can add `res.locals.auditTarget` (e.g. a paper id)
 * and `res.locals.auditDetails` (a short summary; secrets are removed).
 */
export const adminAuditTrail = (req: any, res: any, next: any) => {
  if (READS.has(req.method)) return next();
  res.on("finish", () => {
    // A dry run that changed nothing (e.g. checking a paper's JSON).
    if (res.locals.auditSkip) return;
    const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : `${req.baseUrl}${req.path}`;
    void adminAudit.record({
      userId: typeof req.user === "string" ? req.user : null,
      action: `${req.method} ${route}`,
      target: res.locals.auditTarget ?? (req.params && Object.values(req.params)[0]) ?? null,
      status: res.statusCode,
      ip: req.ip,
      userAgent: req.headers?.["user-agent"],
      details: res.locals.auditDetails ?? null,
    });
  });
  return next();
};
