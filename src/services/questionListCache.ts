// Step 4.4: cache for GET /api/question/get pages.
// The key carries the question-data version from 4.1 (questionMeta:version),
// which every admin question/paper/chapter change bumps, so a change shows
// at once; old versions just expire. 2 Redis reads on a hit, 0 DB queries.
// If Redis fails, the page comes from the DB.
import { questionRedisclient } from "../lib/redis";
import { QUESTION_META_VERSION_KEY } from "./questionMetaCache";

export const QUESTION_PAGE_DEFAULT = 100;
export const QUESTION_PAGE_MAX = 200;
const TTL_SEC = 600;

type Filters = {
  year?: number;
  chapterId?: string;
  paperId?: string;
  questionId?: string;
  subject?: string;
  page: number;
  limit: number;
};

class QuestionListCache {
  constructor(private redis = () => questionRedisclient) {}

  async get(f: Filters, load: () => Promise<any[]>): Promise<any[]> {
    let key: string | null = null;
    try {
      const ver = (await this.redis().get(QUESTION_META_VERSION_KEY)) ?? "0";
      key = `questions:list:${ver}:${JSON.stringify([f.year ?? null, f.chapterId ?? null, f.paperId ?? null, f.questionId ?? null, f.subject ?? null, f.page, f.limit])}`;
      const hit = await this.redis().get(key);
      if (hit) return JSON.parse(hit);
    } catch (err: any) {
      console.error("questionListCache: read failed, using the DB:", err?.message ?? err);
      key = null;
    }

    const rows = await load();
    if (key) {
      try {
        await this.redis().setEx(key, TTL_SEC, JSON.stringify(rows));
      } catch (err: any) {
        console.error("questionListCache: write failed:", err?.message ?? err);
      }
    }
    return rows;
  }
}

export const questionListCache = new QuestionListCache();
