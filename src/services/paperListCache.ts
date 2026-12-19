// Step 4.4: one cache for the papers list, used by GET /api/paper/get and
// GET /api/testStatus/paperAttemptsDetails (which used to hit the DB on
// every call).
//
// Before, the list was cached for 7 days and never cleared, so a new paper
// or a new question's marks took up to a week to show. Now: 10 min, and
// admin writes (paper create/delete, question added) clear it at once.
// If Redis fails, the list comes from the DB as before.
import { ExamName } from "@prisma/client";
import { questionRedisclient, redisConfig } from "../lib/redis";

const TTL_SEC = 600;
const KEYS_SET = "papers:list:keys"; // every list key written, for invalidate()

class PaperListCache {
  constructor(private redis = () => questionRedisclient) {}

  /** Same result as paper.gettingPaperInformation(year, examName). */
  async get(year: number, examName?: ExamName): Promise<any> {
    // Unknown exam names are treated as JEE_MAIN by the DB layer; don't let
    // arbitrary query strings create cache keys.
    const cacheable = examName === undefined || Object.values(ExamName).includes(examName);
    const key = redisConfig.getRedisPapersList(year, examName);

    if (cacheable) {
      try {
        const hit = await this.redis().get(key);
        if (hit) return JSON.parse(hit);
      } catch (err: any) {
        console.error("paperListCache: read failed, using the DB:", err?.message ?? err);
      }
    }

    // Loaded here, not at the top: paper.db imports this file (invalidate).
    const { paper } = await import("../repositories/paper.db");
    const list = await paper.gettingPaperInformation(year, examName);
    if (cacheable && Array.isArray(list)) {
      try {
        await this.redis()
          .multi()
          .setEx(key, TTL_SEC, JSON.stringify(list))
          .sAdd(KEYS_SET, key)
          .expire(KEYS_SET, 86400)
          .exec();
      } catch (err: any) {
        console.error("paperListCache: write failed:", err?.message ?? err);
      }
    }
    return list;
  }

  /** Called after any change to papers or their totals. Never throws. */
  async invalidate() {
    try {
      const keys = await this.redis().sMembers(KEYS_SET);
      await this.redis().del([...keys, KEYS_SET]);
    } catch (err: any) {
      console.error("paperListCache: clear failed; lists refresh within 10 min:", err?.message ?? err);
    }
  }
}

export const paperListCache = new PaperListCache();
