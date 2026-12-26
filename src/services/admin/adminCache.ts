// Clears the caches an admin change makes stale, so students see it at once.
// Never throws: a cache that can't be cleared expires on its own.
import { questionRedisclient, redisConfig } from "../../lib/redis";
import { paperListCache } from "../paperListCache";
import { questionMetaCache } from "../questionMetaCache";

async function del(keys: string[]) {
  const unique = [...new Set(keys.filter(Boolean))];
  if (unique.length === 0) return;
  try {
    await questionRedisclient.del(unique);
  } catch (err: any) {
    console.error("[admin] cache clear failed; it expires on its own:", err?.message ?? err);
  }
}

/** After a paper's questions, totals or status change. */
export async function clearPaperCaches(paperId: string, chapterIds: Iterable<string | null | undefined> = []) {
  const keys = [redisConfig.getRedisPaperData(paperId), redisConfig.getRedisPaperDataNoAnswers(paperId)];
  for (const id of chapterIds) if (id) keys.push(redisConfig.getRedisQuestionsUsingChapterId(id));
  await del(keys);
  await questionMetaCache.invalidate();
  await paperListCache.invalidate();
}

/** After chapters are created, renamed, moved or merged. */
export async function clearChapterCaches(c: { ids?: string[]; names?: string[]; groups?: string[]; subjects?: string[] }) {
  const keys: string[] = [];
  for (const id of c.ids ?? []) {
    keys.push(redisConfig.getRedisChapterDataUsingChapterId(id), redisConfig.getRedisQuestionsUsingChapterId(id));
  }
  for (const name of c.names ?? []) {
    // Looked up by the name as typed, so clear the usual spellings.
    for (const n of [name, name.toLowerCase(), name.trim()]) keys.push(redisConfig.getRedisChapterDataUsingChapterName(n));
  }
  for (const g of c.groups ?? []) keys.push(redisConfig.getRedisChaptersByGroup(g));
  for (const s of c.subjects ?? []) keys.push(redisConfig.getRedisGroupName(s));
  await del(keys);
  await questionMetaCache.invalidate();
}
