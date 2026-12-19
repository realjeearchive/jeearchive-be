import { Router } from "express";
import { emailController } from "../controllers/emailController";
import { SlidingWindowLog } from "../middlewares/RateLimiters/slidingWindowLog";

const router = Router();

// Public, so limited per IP (plan step 2.5): 5 per minute.
const emailAddLimiter = new SlidingWindowLog(5, 60, "email_add", { byIpOnly: true });

router.post("/add", emailAddLimiter.limit, emailController.addEmail);

export const emailRoutes = router;
