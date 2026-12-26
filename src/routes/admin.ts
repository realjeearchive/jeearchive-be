// =================================================================
// routes/admin.ts → /api/admin
// The admin panel's API. Sign-in routes first; everything after them needs
// a Developer account, an admin token (2-step code), and is rate limited
// and written to the audit log.
// =================================================================

import { Router } from "express";
import { authMiddleware } from "../middlewares/auth";
import { developerRoleMiddleware } from "../middlewares/developerRole";
import { adminAuditTrail, requireAdminMfa } from "../middlewares/admin";
import { SlidingWindowLog } from "../middlewares/RateLimiters/slidingWindowLog";
import { TokenBucket } from "../middlewares/RateLimiters/tokenBucket";
import { RATE_LIMITS } from "../config/rateLimits";
import { requireAjaxHeader, requireOwnSite } from "../config/cors";
import { adminAuthController } from "../controllers/adminAuthController";
import { adminController } from "../controllers/adminController";
import { adminContentController as content } from "../controllers/adminContentController";
import { adminCommsController as comms } from "../controllers/adminCommsController";
import { adminPeopleController as people } from "../controllers/adminPeopleController";
import { adminToolsController as tools } from "../controllers/adminToolsController";
// Big bodies (a whole paper's JSON) are read only on these routes, after
// the sign-in checks above them.
import { uploadBodyParsers } from "../middlewares/security";

const router = Router();

// 5 sign-in attempts a minute per email (a code step counts as one).
const loginLimiter = new SlidingWindowLog(5, 60, "adminLogin");
const apiLimiter = new TokenBucket("admin", RATE_LIMITS.admin);

router.post("/auth/login", loginLimiter.limit, adminAuthController.login);
router.post("/auth/refresh", requireOwnSite, requireAjaxHeader, adminAuthController.refresh);
router.post("/auth/logout", requireOwnSite, requireAjaxHeader, adminAuthController.logout);

router.use(authMiddleware, developerRoleMiddleware, requireAdminMfa, apiLimiter.limit, adminAuditTrail);

router.get("/me", adminController.me);

// Papers and questions (phase 1)
router.get("/papers", content.listPapers);
router.post("/papers", content.createPaper);
router.post("/papers/validate", ...uploadBodyParsers, content.validateQuestions);
router.get("/papers/:id", content.getPaper);
router.patch("/papers/:id", content.updatePaper);
router.post("/papers/:id/status", content.setPaperStatus);
router.delete("/papers/:id", content.deletePaper);
router.post("/papers/:id/questions/batch", ...uploadBodyParsers, content.saveQuestionBatch);
router.post("/papers/:id/questions/clear", content.clearQuestions);
router.delete("/questions/:id", content.deleteQuestion);

// Chapters (phase 1)
router.get("/chapters", content.listChapters);
router.post("/chapters", content.createChapter);
router.patch("/chapters/:id", content.updateChapter);
router.post("/chapters/:id/merge", content.mergeChapter);

// Notifications, support and banner (phase 2)
// Overview and students (phase 3)
router.get("/overview", people.overview);

router.get("/notifications", comms.listNotifications);
router.post("/notifications", comms.sendNotification);
router.post("/notifications/preview", comms.previewNotification);
router.get("/notifications/:id", comms.getNotification);
router.delete("/notifications/:id", comms.deleteNotification);
router.get("/students/find", comms.findStudents);
router.get("/students", people.listStudents);
router.get("/students/:id", people.getStudent);
router.post("/students/:id/sign-out", people.signOutStudent);
router.post("/students/:id/verify", people.verifyStudent);

router.get("/support", comms.listSupport);
router.post("/support/status", comms.setSupportStatus);
router.get("/support/:id", comms.getSupport);
router.post("/support/:id/reply", comms.replySupport);

router.get("/banner", comms.getBanner);
router.put("/banner", comms.saveBanner);
router.post("/banner/end", comms.endBanner);

// Tools and audit log (phase 4)
router.get("/system", tools.status);
router.get("/system/queues/:queue/failed", tools.failedJobs);
router.post("/system/queues/:queue/retry", tools.retryFailedJobs);
router.post("/system/clear-cache", tools.clearCache);
router.get("/audit", tools.auditLog);

export const adminRoutes = router;
