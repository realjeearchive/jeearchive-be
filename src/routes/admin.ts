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

const router = Router();

// 5 sign-in attempts a minute per email (a code step counts as one).
const loginLimiter = new SlidingWindowLog(5, 60, "adminLogin");
const apiLimiter = new TokenBucket("admin", RATE_LIMITS.admin);

router.post("/auth/login", loginLimiter.limit, adminAuthController.login);
router.post("/auth/refresh", requireOwnSite, requireAjaxHeader, adminAuthController.refresh);
router.post("/auth/logout", requireOwnSite, requireAjaxHeader, adminAuthController.logout);

router.use(authMiddleware, developerRoleMiddleware, requireAdminMfa, apiLimiter.limit, adminAuditTrail);

router.get("/me", adminController.me);

export const adminRoutes = router;
