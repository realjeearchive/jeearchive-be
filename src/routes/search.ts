import { Router, Request, Response } from "express";
import { searchEngine } from "../utils/similarity";
import { authMiddleware } from "../middlewares/auth";
import { SlidingWindowLog } from "../middlewares/RateLimiters/slidingWindowLog";

const router = Router();

// Chapter search for autocomplete. Each call costs a Nomic embedding
// request, so: logged-in users only, 10 per minute each, short queries only
// (plan step 2.5).
const searchLimiter = new SlidingWindowLog(10, 60, "search_chapter", { byUser: true });

router.post(
  "/chapter",
  authMiddleware,
  searchLimiter.limit,
  async (req: Request, res: Response): Promise<any> => {
    try {
      const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
      if (!query) return res.status(400).json({ error: "Query is required" });
      if (query.length > 100) return res.status(400).json({ error: "Query is too long (max 100 characters)" });

      const results = await searchEngine.findChapter(query);

      return res.json({
        success: true,
        matches: results.map((r) => ({
          chapterName: r.name,
          subject: r.subject,
          chapterSlug: r.slug,
          confidence: r.score,
          details: r.matchDetails,
        })),
      });
    } catch (error) {
      console.error("Search failed:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

export const searchRoutes = router;
