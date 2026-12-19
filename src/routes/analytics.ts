import { Router } from "express";
import { analyticsController } from "../controllers/analyticsController";
import { authMiddleware } from "../middlewares/auth";
import { TokenBucket } from "../middlewares/RateLimiters/tokenBucket";
import { RATE_LIMITS } from "../config/rateLimits";

const dashboardLimiter = new TokenBucket('dashboard', RATE_LIMITS.analyticsDashboard);
const testAnalyticsLimiter = new TokenBucket('testAnalytics', RATE_LIMITS.analyticsTest);
const analyticsLimiter = new TokenBucket('analytics', RATE_LIMITS.analyticsWindow) ; 

const router = Router() ; 

router.get("/dashboard" ,authMiddleware ,dashboardLimiter.limit ,   analyticsController.studentReport) ;

router.get("/analyticsWindow" , authMiddleware , analyticsLimiter.limit ,  analyticsController.analyticsData) ; 

router.get("/test" ,authMiddleware , testAnalyticsLimiter.limit ,  analyticsController.testAnalytics) ; 

router.get("/streak", authMiddleware, analyticsController.getStreakStatus);

export const analyticsRoutes = router ; 