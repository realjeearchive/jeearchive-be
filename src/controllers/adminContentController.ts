// =================================================================
// controllers/adminContentController.ts
// /api/admin papers, questions and chapters (phase 1). Thin: checks and
// work live in services/admin/*. Every change sets what the audit log
// records (target + a short summary, never the questions themselves).
// =================================================================

import { audit, handle, skipAudit } from "./adminHttp";
import { paperAdmin } from "../services/admin/paperAdmin";
import { chapterAdmin } from "../services/admin/chapterAdmin";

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
    skipAudit(res); // saves nothing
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
