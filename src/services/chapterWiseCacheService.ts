// =================================================================
// services/chapterWiseCacheService.ts
// Practice attempts that are not in the DB yet (plan step 3.4).
//
// Readers (dashboard, reports, attempt history) add these on top of the
// DB, so a student sees an attempt the moment it is submitted.
//
// Per student (all keys start with the studentId for ring routing):
//   <sid>:practice:pending:<questionId>  list  JSON attempts, oldest first
//   <sid>:practice:pendingQs             set   questionIds with a list
//
// Before 3.4 each question had one JSON array (<sid>:chapterWise:attempt:<q>)
// rewritten on every submit (two quick submits could lose one) and no TTL.
// Those keys are still read until the messages queued for them are done.
// =================================================================

import { randomUUID } from "crypto";
import { cacheService } from "../lib/caching";
import redisManager from "../lib/redisManager";
import { RedisScript } from "../lib/redisScript";

export interface CachedAttemptData {
  attemptId?: string; // row id in the DB once written (step 3.4)
  studentId?: string;
  questionId?: string;
  timeSpent: number;
  userAnswer: string[];
  status: string;
  isCorrect?: boolean;
  marksObtained?: number;
  marks?: number;
  positiveMarks?: number;
  negativeMarks?: number;
  verdict?: string;
  type?: string;
  questionType?: string;
  subjectId?: string;
  chapterId?: string | null;
  examName?: string | null;
  exam?: string | null;
  timestamp?: number;
}

/** A pending attempt as stored since 3.4: always has an id and a timestamp. */
export type PendingAttempt = CachedAttemptData & { attemptId: string; questionId: string; timestamp: number };

// Refreshed on every submit. Only matters if the worker is down this long.
const TTL_SECONDS = 7 * 24 * 3600;
const FLUSH_LOCK_MS = 60_000;

// Write-behind (step 3.4): students with attempts waiting for the DB.
// Sorted set, member studentId, score = time of the oldest waiting attempt.
export const PRACTICE_DIRTY_KEY = "practice:dirty";

/**
 * How long practice attempts may wait in Redis before the DB write, in ms.
 * 0 (default) writes each submit right away (one transaction, no reads).
 * Set PRACTICE_DB_INTERVAL_SEC=300 only when Redis keeps its data across
 * restarts: until the write, the attempt lives only in Redis.
 */
export function practiceDbIntervalMs(): number {
  const sec = Number(process.env.PRACTICE_DB_INTERVAL_SEC ?? 0);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

const keys = (userId: string) => ({
  set: `${userId}:practice:pendingQs`,
  list: (questionId: string) => `${userId}:practice:pending:${questionId}`,
  lock: `${userId}:practice:flushLock`,
  legacySet: `${userId}:chapterWise:activeQuestionsSet`,
  legacy: (questionId: string) => `${userId}:chapterWise:attempt:${questionId}`,
});

// KEYS: set, list. ARGV: questionId, json, ttl.
const PUSH = new RedisScript(`
redis.call("SADD", KEYS[1], ARGV[1])
redis.call("RPUSH", KEYS[2], ARGV[2])
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
redis.call("EXPIRE", KEYS[2], tonumber(ARGV[3]))
return 1
`);

// Drop the first ARGV[2] entries (the ones just written to the DB). New
// attempts are appended at the end, so they are never dropped.
// KEYS: set, list. ARGV: questionId, count.
const TRIM = new RedisScript(`
redis.call("LTRIM", KEYS[2], tonumber(ARGV[2]), -1)
if redis.call("LLEN", KEYS[2]) == 0 then
  redis.call("DEL", KEYS[2])
  redis.call("SREM", KEYS[1], ARGV[1])
end
return 1
`);

const UNLOCK = new RedisScript(`
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0
`);

const parse = (raw: string): PendingAttempt | null => {
  try {
    const a = JSON.parse(raw);
    return a && a.attemptId && a.questionId ? a : null;
  } catch {
    return null;
  }
};

class ChapterWiseCacheService {
  private client(userId: string) {
    return redisManager.getDashboardRedis(userId);
  }

  /** Stores a submitted attempt until it is in the DB. Returns it with id and timestamp set. */
  public async addPending(userId: string, questionId: string, data: CachedAttemptData): Promise<PendingAttempt> {
    const attempt: PendingAttempt = {
      ...data,
      attemptId: data.attemptId ?? randomUUID(),
      questionId,
      timestamp: data.timestamp ?? Date.now(),
    };
    const k = keys(userId);
    await PUSH.run(this.client(userId), [k.set, k.list(questionId)], [questionId, JSON.stringify(attempt), TTL_SECONDS]);
    return attempt;
  }

  /** Pending attempts for one question (new and pre-3.4 keys). */
  public async getAttemptData(userId: string, questionId: string): Promise<CachedAttemptData[]> {
    const k = keys(userId);
    const [list, legacy] = await Promise.all([
      this.client(userId).lRange(k.list(questionId), 0, -1),
      cacheService.getCache(k.legacy(questionId)),
    ]);
    const fresh = (list as string[]).map(parse).filter(Boolean) as CachedAttemptData[];
    return [...(Array.isArray(legacy) ? legacy : []), ...fresh];
  }

  /** All pending attempts of a student, by questionId (new and pre-3.4 keys). */
  public async getAllActiveAttempts(userId: string): Promise<Record<string, CachedAttemptData[]>> {
    const k = keys(userId);
    const client = this.client(userId);
    const [qs, legacyQs] = (await Promise.all([client.sMembers(k.set), client.sMembers(k.legacySet)])) as string[][];
    const attempts: Record<string, CachedAttemptData[]> = {};
    await Promise.all(
      [...new Set([...(qs ?? []), ...(legacyQs ?? [])])].map(async (questionId) => {
        const data = await this.getAttemptData(userId, questionId);
        if (data.length) attempts[questionId] = data;
      }),
    );
    return attempts;
  }

  /** Pending attempts in the new format, with how many were read per question (for trimPending). */
  public async readPending(userId: string): Promise<{ attempts: PendingAttempt[]; counts: Record<string, number> }> {
    const k = keys(userId);
    const client = this.client(userId);
    const qs = ((await client.sMembers(k.set)) ?? []) as string[];
    const attempts: PendingAttempt[] = [];
    const counts: Record<string, number> = {};
    if (!qs.length) return { attempts, counts };
    let m: any = client.multi();
    for (const q of qs) m = m.lRange(k.list(q), 0, -1);
    const lists = (await m.exec()) as unknown as string[][];
    qs.forEach((q, i) => {
      const raw = lists[i] ?? [];
      counts[q] = raw.length;
      for (const r of raw) {
        const a = parse(r);
        if (a) attempts.push(a);
      }
    });
    return { attempts, counts };
  }

  /** Removes attempts readPending returned, once they are in the DB. */
  public async trimPending(userId: string, counts: Record<string, number>) {
    const k = keys(userId);
    const client = this.client(userId);
    await Promise.all(
      Object.entries(counts).map(([q, n]) => TRIM.run(client, [k.set, k.list(q)], [q, n])),
    );
  }

  /** True if the student still has attempts waiting (new format). */
  public async hasPending(userId: string): Promise<boolean> {
    return (await this.client(userId).sCard(keys(userId).set)) > 0;
  }

  /** Heartbeat route only (never called by the frontend; removed in step 3.5). Old format. */
  public async upsertAttemptData(userId: string, questionId: string, data: CachedAttemptData) {
    const k = keys(userId);
    await this.client(userId).sAdd(k.legacySet, questionId);
    const arr: CachedAttemptData[] = (await cacheService.getCache(k.legacy(questionId))) || [];
    arr.push({ ...data, timestamp: Date.now() });
    await cacheService.setCache(k.legacy(questionId), arr);
  }

  /** Pre-3.4 messages: drop that question's old-format key, as the old worker did. */
  public async deleteAttemptData(userId: string, questionId: string) {
    const k = keys(userId);
    await this.client(userId).sRem(k.legacySet, questionId);
    await cacheService.deleteCache(k.legacy(questionId));
  }

  /** One DB write of a student's pending attempts at a time. Returns a release function, or null if busy. */
  public async lock(userId: string): Promise<(() => Promise<void>) | null> {
    const client = this.client(userId);
    const key = keys(userId).lock;
    const token = randomUUID();
    if ((await client.set(key, token, { NX: true, PX: FLUSH_LOCK_MS })) !== "OK") return null;
    return async () => {
      await UNLOCK.run(client, [key], [token]).catch(() => {});
    };
  }

  // ── Write-behind tracking ─────────────────────────────────────
  private dirtyClient() {
    return redisManager.getDashboardRedis(PRACTICE_DIRTY_KEY);
  }

  /** Marks the student as having waiting attempts (keeps the oldest time). */
  public async markDirty(userId: string, at: number) {
    await this.dirtyClient().zAdd(PRACTICE_DIRTY_KEY, { score: at, value: userId }, { NX: true });
  }

  public async clearDirty(userId: string) {
    await this.dirtyClient().zRem(PRACTICE_DIRTY_KEY, userId);
  }

  /** Students whose oldest waiting attempt is older than `before` (ms). */
  public async dueForFlush(before: number, limit: number): Promise<string[]> {
    return (await this.dirtyClient().zRangeByScore(PRACTICE_DIRTY_KEY, 0, before, {
      LIMIT: { offset: 0, count: limit },
    })) as string[];
  }
}

export const chapterWiseCacheService = new ChapterWiseCacheService();
