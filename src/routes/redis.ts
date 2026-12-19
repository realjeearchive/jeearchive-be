import { Router } from "express";
import { redisController } from "../controllers/redisController";
import { developerRoleMiddleware } from "../middlewares/developerRole";
import { authMiddleware } from "../middlewares/auth";

// Developer-only Redis tools (plan step 2.4). Adding/removing ring nodes and
// shutting Redis down through the API were removed: rings come from env at
// startup.
const router = Router();

// List ring nodes (passwords redacted).
router.get("/cluster/nodes", authMiddleware, developerRoleMiddleware, redisController.getActiveNodes);

// Delete one question-cache key, e.g. { "key": "PaperData:<paperId>" }.
router.post("/cluster/flush", authMiddleware, developerRoleMiddleware, redisController.flushData);

export const adminRedisRoutes = router;
