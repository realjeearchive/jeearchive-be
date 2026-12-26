// =================================================================
// controllers/adminToolsController.ts
// /api/admin tools and audit log (phase 4). Thin: the work lives in
// services/admin/systemAdmin.ts and auditAdmin.ts.
// =================================================================

import { audit, handle } from "./adminHttp";
import { auditAdmin } from "../services/admin/auditAdmin";
import { systemAdmin } from "../services/admin/systemAdmin";

export const adminToolsController = {
  status: handle(async () => ({ message: "System", data: await systemAdmin.status() })),

  failedJobs: handle(async (req) => ({ message: "Failed jobs", data: await systemAdmin.failed(req.params.queue) })),

  retryFailedJobs: handle(async (req, res) => {
    const done = await systemAdmin.retry(req.params.queue);
    audit(res, done.queue, { moved: done.moved, left: done.left });
    return { message: done.moved ? `Sent ${done.moved} job(s) back to try again` : "No failed jobs", data: done };
  }),

  clearCache: handle(async (req, res) => {
    // Set first, so a refused request still shows which paper was asked for.
    const asked = req.body?.paperId;
    audit(res, typeof asked === "string" ? asked.trim().slice(0, 64) || null : null);
    const done = await systemAdmin.clearCache(req.body ?? {});
    audit(res, done.paperId, { cleared: done.cleared });
    return { message: "Cache cleared", data: done };
  }),

  auditLog: handle(async (req) => ({
    message: "Audit log",
    data: await auditAdmin.list({ page: req.query.page, who: req.query.who, type: req.query.type, failed: req.query.failed }),
  })),
};
