import redisManager, { redactUrl } from "../lib/redisManager";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { RedisInstanceConfig } from "../types/redis.types";

// Plan step 2.4. The routes that added/removed ring nodes and shut Redis
// down are gone: they connected to any URL from the request body (SSRF) and
// rebalanced with KEYS * on production Redis. The rings are now set up from
// env at startup (step 1.1). What is left is read-only node listing and
// deleting one cache key.

// Keys of the question cache (all written with setEx; safe to delete, they
// are rebuilt from the database on the next request). Nothing else may be
// deleted through the API: in production this Redis may also hold logins,
// rate limits and solved-question bitmaps.
const CACHE_KEY_PREFIXES = [
  "PaperData:",
  "QuestionsUsingChapterId:",
  "ChapterDataUsingChapterName:",
  "ChapterDataUsingChapterId:",
  "GroupName:",
  "ChaptersByGroup:",
  "papers:list:",
  "ExamId:",
];
const CACHE_KEYS_EXACT = ["ExamList"];

export function isDeletableCacheKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > 300) return false;
  if (/[*?\[\]\s]/.test(key)) return false; // no patterns, no whitespace
  return CACHE_KEYS_EXACT.includes(key) || CACHE_KEY_PREFIXES.some((p) => key.startsWith(p) && key.length > p.length);
}

/** Node info without passwords, usernames or credentials in URLs. */
function describeNode(c: RedisInstanceConfig) {
  return c.type === 2
    ? { type: 2, url: redactUrl(c.url) }
    : { type: 1, host: c.host, port: c.port };
}

export class RedisController {
  // GET /api/redis/cluster/nodes
  public getActiveNodes = async (_req: any, res: any) => {
    try {
      const { authNodes, dashboardNodes } = redisManager.getActiveClusters();
      return res.status(200).json(
        new ApiResponse("Successfully fetched active Redis clusters.", {
          authNodes: authNodes.map(describeNode),
          dashboardNodes: dashboardNodes.map(describeNode),
        }),
      );
    } catch (err: any) {
      console.error("Error fetching Redis nodes:", err);
      return res.status(500).json(new ApiError("Failed to fetch active nodes."));
    }
  };

  // POST /api/redis/cluster/flush  { key }  — one question-cache key only.
  public flushData = async (req: any, res: any) => {
    try {
      const key = req.body?.key;
      if (!isDeletableCacheKey(key)) {
        return res.status(400).json(
          new ApiError(
            `Give one question-cache key, e.g. PaperData:<paperId>. Allowed: ${[...CACHE_KEYS_EXACT, ...CACHE_KEY_PREFIXES.map((p) => p + "…")].join(", ")}`,
            400,
          ),
        );
      }
      const { questionRedisclient } = await import("../lib/redis");
      // A paper has two cached copies (with and without answers, step 2.3).
      const keys = key.startsWith("PaperData:") ? [key.replace(/:student$/, ""), key.replace(/:student$/, "") + ":student"] : [key];
      const deleted = await questionRedisclient.del(keys);
      console.info(`[Admin] Deleted cache key(s): ${keys.join(", ")} by user ${req.user}`);
      return deleted > 0
        ? res.status(200).json(new ApiResponse(`Deleted: ${keys.join(", ")}`))
        : res.status(404).json(new ApiError(`Key not found: ${key}`, 404));
    } catch (err: any) {
      console.error("Error deleting cache key:", err);
      return res.status(500).json(new ApiError("Failed to delete cache key."));
    }
  };
}

export const redisController = new RedisController();
