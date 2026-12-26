// =================================================================
// controllers/adminPeopleController.ts
// /api/admin overview and students (phase 3). Thin: the work lives in
// services/admin/overviewAdmin.ts and studentAdmin.ts.
// =================================================================

import { audit, handle } from "./adminHttp";
import { overviewAdmin } from "../services/admin/overviewAdmin";
import { studentAdmin } from "../services/admin/studentAdmin";

export const adminPeopleController = {
  overview: handle(async (req) => ({ message: "Overview", data: await overviewAdmin.get(req.query.range) })),

  listStudents: handle(async (req) => ({
    message: "Students",
    data: await studentAdmin.list({ q: req.query.q, filter: req.query.filter, page: req.query.page }),
  })),

  getStudent: handle(async (req) => ({ message: "Student", data: await studentAdmin.get(req.params.id) })),

  signOutStudent: handle(async (req, res) => {
    const done = await studentAdmin.signOut(req.params.id);
    audit(res, done.id, { email: done.email, devices: done.devices });
    return { message: "Signed out everywhere", data: done };
  }),

  verifyStudent: handle(async (req, res) => {
    const done = await studentAdmin.verify(req.params.id);
    audit(res, done.id, { email: done.email });
    return { message: "Email marked verified", data: done };
  }),
};
