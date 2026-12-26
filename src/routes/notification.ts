import { Router } from "express";
import { notificationController } from "../controllers/notificationController";
import { developerRoleMiddleware } from "../middlewares/developerRole";
import { authMiddleware } from "../middlewares/auth";
import { TokenBucket } from "../middlewares/RateLimiters/tokenBucket";
import { RATE_LIMITS } from "../config/rateLimits";

const router = Router();

const listLimiter = new TokenBucket('notificationListLimiter', RATE_LIMITS.notificationList);
const countLimiter = new TokenBucket('notificationCountLimiter', RATE_LIMITS.notificationCount);
const readLimiter = new TokenBucket('notificationReadLimiter', RATE_LIMITS.notificationRead);
const supportLimiter = new TokenBucket('supportMessageLimiter', RATE_LIMITS.supportMessage);

// Developer: send, and see what was sent / what students wrote.
router.post('/sendingMailToParticularUser', authMiddleware, developerRoleMiddleware, notificationController.sendingEmailParticularUser);
router.post('/sendingEmailToAll', authMiddleware, developerRoleMiddleware, notificationController.sendingEmailToAllUser);
router.get('/broadcasts', authMiddleware, developerRoleMiddleware, notificationController.listBroadcasts);
router.get('/gettingAllUserNotifications', authMiddleware, developerRoleMiddleware, notificationController.gettingEmailFromTheAllTheUser);
router.post('/gettingParticularUserNotifications', authMiddleware, developerRoleMiddleware, notificationController.gettingEmailFromTheParticularUser);

// Student: the bell.
router.get('/getNotification', authMiddleware, listLimiter.limit, notificationController.getEmailsOfUser);
router.get('/unreadCount', authMiddleware, countLimiter.limit, notificationController.unreadCount);
router.post('/markRead', authMiddleware, readLimiter.limit, notificationController.markRead);
router.post('/markAllRead', authMiddleware, readLimiter.limit, notificationController.markAllRead);

// Student: Help & Support.
router.post('/sendEmailToSupport', authMiddleware, supportLimiter.limit, notificationController.emailToSupport);

export const notificationRoutes = router;
