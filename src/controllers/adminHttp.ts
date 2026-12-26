// =================================================================
// controllers/adminHttp.ts
// What every /api/admin controller shares: answering in one shape, and
// telling the audit log what changed.
// =================================================================

import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { AdminError } from "../services/admin/errors";

export type Handler = (req: any, res: any) => Promise<{ message: string; data: any; status?: number }>;

/** Runs a handler; AdminError → its status and message, anything else → 500. */
export function handle(fn: Handler) {
  return async (req: any, res: any) => {
    try {
      const out = await fn(req, res);
      return res.status(out.status ?? 200).json(new ApiResponse(out.message, out.data));
    } catch (err: any) {
      if (err instanceof AdminError) {
        return res.status(err.status).json(new ApiError(err.message, { ...(err.code ? { code: err.code } : {}), ...(err.details ?? {}) }));
      }
      console.error(`[admin] ${req.method} ${req.originalUrl} failed:`, err?.message ?? err);
      return res.status(500).json(new ApiError("Something went wrong on the server. Try again."));
    }
  };
}

/** What the audit log records for this change: its target and a short summary. */
export const audit = (res: any, target: string | null, details?: Record<string, unknown>) => {
  res.locals.auditTarget = target;
  if (details) res.locals.auditDetails = details;
};

/** A request that changes nothing (a preview): not written to the audit log. */
export const skipAudit = (res: any) => {
  res.locals.auditSkip = true;
};
