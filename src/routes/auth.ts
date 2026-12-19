import { Router } from "express";
import { authController } from "../controllers/authController";
import { authMiddleware } from "../middlewares/auth";
import { SlidingWindowLog } from "../middlewares/RateLimiters/slidingWindowLog";
import { MAX_ATTEMENTS, WINDOW_SIZE } from "../config/env";
import { RateLimiter } from "../interfaces/rateLimiterInterface";
// redisClient import yahan se hata diya gaya hai!

import { requireOwnSite } from "../config/cors";
import ApiError from "../utils/ApiError";

/** POST refresh must carry X-Requested-With (any value): forces a preflight. */
const requireAjaxHeader = (req: any, res: any, next: any) =>
  req.headers["x-requested-with"]
    ? next()
    : res.status(400).json(new ApiError("X-Requested-With header is required"));

const router = Router();

const maxAttempts = parseInt(MAX_ATTEMENTS || "3", 10);
const windowSize = parseInt(WINDOW_SIZE || "60", 10);

// Ab hum RateLimiter mein static redis pass nahi kar rahe hain
const otpGenLimiter : RateLimiter = new SlidingWindowLog(maxAttempts, windowSize, "otp_gen");

const signUpLimiter : RateLimiter = new SlidingWindowLog(maxAttempts, windowSize, "sigUp");

// Fail closed: OTPs are stored in Redis, so without Redis verification can't
// succeed anyway, and an outage must not allow unlimited guesses.
const otpVerifyLimiter : RateLimiter = new SlidingWindowLog(maxAttempts, windowSize, "otp_verify", { onRedisError: "closed" });

// Per email. Fails open so password login keeps working if Redis is down.
const loginLimiter : RateLimiter = new SlidingWindowLog(5, 60, "login");

// Google sends only a credential token (no email), so this is per client IP.
// Many students share one mobile-carrier IP (CGNAT), so keep it generous:
// it only needs to stop scripted floods.
const googleLoginLimiter : RateLimiter = new SlidingWindowLog(30, 60, "google_login", { byIpOnly: true });

router.post("/signup", signUpLimiter.limit, authController.createUser);

router.post(
  "/verifySignUpOTP",
  otpVerifyLimiter.limit,
  authController.verifySignupOtp,
);

router.post("/login", loginLimiter.limit, authController.login);

router.post(
  "/passwordEmailVerification",
  otpGenLimiter.limit,
  authController.forgotPasswordVerification,
);

router.post(
  "/passwordChange",
  authMiddleware,
  authController.forgotPasswordChange,
);

// Refresh uses the cookie, so refuse requests started by other websites
// (step 2.2). POST + X-Requested-With is the new form: the custom header
// forces a CORS preflight, which unknown sites fail. GET stays for the
// current frontend; remove it once the frontend sends POST.
router.post("/refershToken", requireOwnSite, requireAjaxHeader, authController.refershToken);
router.get("/refershToken", requireOwnSite, authController.refershToken);

router.post(
  "/verifyPasswordOTP",
  otpVerifyLimiter.limit,
  authController.verifyForgotPasswordOtp,
);

router.post("/google", googleLoginLimiter.limit, authController.googleLogin);

router.post(
  "/logout" ,
  requireOwnSite ,
  authMiddleware , 
  authController.logout
) 


export const authRoutes = router;
