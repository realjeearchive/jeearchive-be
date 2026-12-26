// =================================================================
// controllers/adminContentController.ts
// /api/admin papers, questions and chapters (phase 1). Thin: checks and
// work live in services/admin/*. Every change sets what the audit log
// records (target + a short summary, never the questions themselves).
// =================================================================

import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { AdminError } from "../services/admin/errors";
import { paperAdmin } from "../services/admin/paperAdmin";
import { chapterAdmin } from "../services/admin/chapterAdmin";

type Handler = (req: any, res: any) => Promise<{ message: string; data: any; status?: number }>;

/** Runs a handler; AdminError → its status and message, anything else → 500. */
function handle(fn: Handler) {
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

const audit = (res: any, target: string | null, details?: Record<string, unknown>) => {
  res.locals.auditTarget = target;
  if (details) res.locals.auditDetails = details;
};

export const adminContentController = {
  // ── papers ──────────────────────────────────────────────────────
  listPapers: handle(async (req) => ({
    message: "Papers",
    data: await paperAdmin.list({ exam: req.query.exam, year: req.query.year, status: req.query.status }),
  })),

  getPaper: handle(async (req) => ({ message: "Paper", data: await paperAdmin.get(req.params.id) })),

  createPaper: handle(async (req, res) => {
    const paper = await paperAdmin.create(req.body ?? {});
    audit(res, paper.id, { exam: paper.exam, year: paper.year, session: paper.session, shift: paper.shift, date: paper.calendarDate });
    return { message: "Paper created as a draft", data: paper, status: 201 };
  }),

  updatePaper: handle(async (req, res) => {
    const paper = await paperAdmin.update(req.params.id, req.body ?? {});
    audit(res, paper.id, { changed: Object.keys(req.body ?? {}) });
    return { message: "Paper updated", data: paper };
  }),

  setPaperStatus: handle(async (req, res) => {
    const out = await paperAdmin.setStatus(req.params.id, req.body?.status);
    audit(res, out.id, { status: out.status, previous: out.previous });
    return { message: `Paper is now ${out.status}`, data: out };
  }),

  deletePaper: handle(async (req, res) => {
    const force = req.query.force === "true" || req.body?.force === true;
    audit(res, req.params.id, { force });
    const out = await paperAdmin.remove(req.params.id, force);
    audit(res, out.id, { force, deletedAttempts: out.deletedAttempts });
    return { message: "Paper deleted", data: out };
  }),

  /** U1: dry run of the questions JSON. Body: the JSON as pasted, or { json }. */
  validateQuestions: handle(async (req, res) => {
    res.locals.auditSkip = true; // saves nothing
    const body = req.body ?? {};
    const input = body.json !== undefined ? body.json : body;
    return { message: "Checked", data: await paperAdmin.validate(input) };
  }),

  saveQuestionBatch: handle(async (req, res) => {
    const out = await paperAdmin.saveBatch(req.params.id, req.body);
    audit(res, req.params.id, {
      saved: out.results.filter((r) => r.ok).map((r) => r.number),
      failed: out.results.filter((r) => !r.ok).map((r) => r.number),
      totals: out.totals,
    });
    return { message: "Batch processed", data: out };
  }),

  clearQuestions: handle(async (req, res) => {
    const out = await paperAdmin.clearQuestions(req.params.id);
    audit(res, req.params.id, { deleted: out.deleted });
    return { message: "Questions removed", data: out };
  }),

  deleteQuestion: handle(async (req, res) => {
    const out = await paperAdmin.deleteQuestion(req.params.id);
    audit(res, out.id, { paperId: out.paperId, number: out.number });
    return { message: "Question deleted", data: out };
  }),

  // ── chapters ────────────────────────────────────────────────────
  listChapters: handle(async (req) => ({ message: "Chapters", data: await chapterAdmin.list({ subject: req.query.subject }) })),

  createChapter: handle(async (req, res) => {
    const c = await chapterAdmin.create(req.body ?? {});
    audit(res, c.id, { name: c.name, subject: c.subject, group: c.group });
    return { message: "Chapter created", data: c, status: 201 };
  }),

  updateChapter: handle(async (req, res) => {
    const c = await chapterAdmin.update(req.params.id, req.body ?? {});
    audit(res, c.id, { changed: Object.keys(req.body ?? {}), name: c.name });
    return { message: "Chapter updated", data: c };
  }),

  mergeChapter: handle(async (req, res) => {
    const out = await chapterAdmin.merge(req.params.id, req.body?.into);
    audit(res, req.params.id, { from: out.from.name, into: out.into.name, movedQuestions: out.movedQuestions });
    return { message: `Merged into ${out.into.name}`, data: out };
  }),
};
