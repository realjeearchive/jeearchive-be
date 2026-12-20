// =================================================================
// services/autosaveStore.ts
// Cumulative copy of an in-progress test in Redis (plan step 1.4).
//
// Before: Redis held only the *latest delta* (overwritten on every
// autosave) and was deleted by the worker after each DB write, so a lost
// queue message lost those answers for good. getPaper also looked it up
// with a key containing `created_at`, which the frontend never sends, so it
// was never read.
//
// Now, per test (all keys start with the studentId for ring routing):
//   <sid>:autosave:<testId>:q     hash  questionId -> JSON of that question
//   <sid>:autosave:<testId>:qseq  hash  questionId -> seq of its last change
//   <sid>:autosave:<testId>:meta  hash  seq, flushedSeq, timeLeft,
//                                       activeSection, activeQuestionId,
//                                       state, paperId, updatedAt, submitted
//
// Every autosave merges into the hashes (HSET) and bumps `seq`. The worker
// writes questions whose seq > flushedSeq, then raises flushedSeq. Lost,
// duplicated or out-of-order queue messages no longer matter: any message
// makes the worker write the latest state.
// =================================================================

import { randomUUID } from "crypto";
import redisManager from "../lib/redisManager";
import { RedisScript } from "../lib/redisScript";

// Refreshed on every save. Paused tests resumed later still have their data
// in the DB (every change is flushed: per autosave, or within
// AUTOSAVE_DB_INTERVAL_SEC with write-behind), so expiry only drops a cache.
const TTL_SECONDS = 48 * 3600;

// Write-behind (step 3.2): tests with changes not yet in the DB.
// Sorted set, member "<studentId>|<testId>", score = time of the last save.
// Lives on one ring node (routed by this fixed key).
export const DIRTY_KEY = "autosave:dirty";

/**
 * How often an in-progress test is written to the DB, in ms. 0 (default)
 * writes every autosave (step 3.3's 2 statements). Set
 * AUTOSAVE_DB_INTERVAL_SEC=600 only when Redis keeps its data across
 * restarts (AOF/RDB persistence): until a flush, answers live only in Redis.
 */
export function autosaveDbIntervalMs(): number {
  const sec = Number(process.env.AUTOSAVE_DB_INTERVAL_SEC ?? 0);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}
const FLUSH_LOCK_MS = 30_000;

export interface AutosaveQuestion {
  questionId: string;
  userAnswer: string[];
  isVisited: boolean;
  markedForReview: boolean;
  timeSpent: number;
  status: string;
}

export interface AutosaveMetaInput {
  paperId: string;
  timeLeft: number;
  activeSection: string | null;
  activeQuestionId: string | null;
  state: string;
}

export interface AutosaveSnapshot {
  seq: number;
  flushedSeq: number;
  submitted: boolean;
  meta: AutosaveMetaInput & { updatedAt: number };
  questions: Map<string, AutosaveQuestion & { seq: number }>;
}

const keysFor = (studentId: string, testId: string) => {
  const base = `${studentId}:autosave:${testId}`;
  return { q: `${base}:q`, qseq: `${base}:qseq`, meta: `${base}:meta`, lock: `${base}:lock` };
};

// KEYS: q, qseq, meta. ARGV: ttl, nMetaPairs, metaPairs..., then
// (questionId, json) pairs. Returns {new seq, flushedAt}, or {-1, 0} if
// already submitted.
const SAVE = new RedisScript(`
if redis.call("HGET", KEYS[3], "submitted") == "1" then return {-1, 0} end
local seq = redis.call("HINCRBY", KEYS[3], "seq", 1)
local ttl = tonumber(ARGV[1])
local nMeta = tonumber(ARGV[2])
local i = 3
for _ = 1, nMeta do
  redis.call("HSET", KEYS[3], ARGV[i], ARGV[i + 1])
  i = i + 2
end
while i <= #ARGV do
  redis.call("HSET", KEYS[1], ARGV[i], ARGV[i + 1])
  redis.call("HSET", KEYS[2], ARGV[i], seq)
  i = i + 2
end
redis.call("EXPIRE", KEYS[1], ttl)
redis.call("EXPIRE", KEYS[2], ttl)
redis.call("EXPIRE", KEYS[3], ttl)
return {seq, tonumber(redis.call("HGET", KEYS[3], "flushedAt") or "0")}
`);

// Raise flushedSeq to ARGV[1] if it is higher (never lowers it) and record
// the flush time ARGV[2]. Returns 1 if everything saved so far is flushed.
const MARK_FLUSHED = new RedisScript(`
if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
local cur = tonumber(redis.call("HGET", KEYS[1], "flushedSeq") or "0")
local seq = tonumber(ARGV[1])
if seq > cur then redis.call("HSET", KEYS[1], "flushedSeq", seq) else seq = cur end
redis.call("HSET", KEYS[1], "flushedAt", ARGV[2])
if seq >= tonumber(redis.call("HGET", KEYS[1], "seq") or "0") then return 1 end
return 0
`);

// Remove a dirty entry only if no save happened after ARGV[2] (ms): a save
// that lands during a flush keeps the test marked.
const CLEAR_DIRTY = new RedisScript(`
local score = redis.call("ZSCORE", KEYS[1], ARGV[1])
if score and tonumber(score) <= tonumber(ARGV[2]) then
  return redis.call("ZREM", KEYS[1], ARGV[1])
end
return 0
`);

// Delete the lock only if we still own it.
const UNLOCK = new RedisScript(`
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0
`);

class AutosaveStore {
  private client(studentId: string) {
    return redisManager.getDashboardRedis(studentId);
  }

  /** Merges one autosave into the test's copy. Returns its seq, or null if the test was submitted. */
  async save(
    studentId: string,
    testId: string,
    meta: AutosaveMetaInput,
    questions: AutosaveQuestion[],
  ): Promise<number | null> {
    const r = await this.saveDetailed(studentId, testId, meta, questions);
    return r ? r.seq : null;
  }

  /** Like save(), also returning when the test was last written to the DB (ms, 0 = never). */
  async saveDetailed(
    studentId: string,
    testId: string,
    meta: AutosaveMetaInput,
    questions: AutosaveQuestion[],
    now: number = Date.now(),
  ): Promise<{ seq: number; flushedAt: number } | null> {
    const k = keysFor(studentId, testId);
    const metaPairs: (string | number)[] = [
      "paperId", meta.paperId ?? "",
      "timeLeft", Number(meta.timeLeft ?? 0),
      "activeSection", meta.activeSection ?? "",
      "activeQuestionId", meta.activeQuestionId ?? "",
      "state", meta.state ?? "IN_PROGRESS",
      "updatedAt", now,
    ];
    const args: (string | number)[] = [TTL_SECONDS, metaPairs.length / 2, ...metaPairs];
    for (const q of questions) args.push(q.questionId, JSON.stringify(q));
    const res = (await SAVE.run(this.client(studentId), [k.q, k.qseq, k.meta], args)) as unknown;
    const [seq, flushedAt] = Array.isArray(res) ? res.map(Number) : [Number(res), 0];
    return seq < 0 ? null : { seq, flushedAt: flushedAt || 0 };
  }

  // ── Write-behind bookkeeping (step 3.2) ─────────────────────────
  private dirtyClient() {
    return redisManager.getDashboardRedis(DIRTY_KEY);
  }

  /** Marks the test as having changes not yet in the DB (score = save time). */
  async markDirty(studentId: string, testId: string, savedAt: number) {
    await this.dirtyClient().zAdd(DIRTY_KEY, { score: savedAt, value: `${studentId}|${testId}` });
  }

  /** Unmarks it, unless it was saved again after `upTo` (ms). */
  async clearDirty(studentId: string, testId: string, upTo: number) {
    await CLEAR_DIRTY.run(this.dirtyClient(), [DIRTY_KEY], [`${studentId}|${testId}`, upTo]);
  }

  /** Tests whose last save is older than `savedBefore` (ms) and still not in the DB. */
  async dueForFlush(savedBefore: number, limit: number): Promise<{ studentId: string; testId: string }[]> {
    const members = await this.dirtyClient().zRangeByScore(DIRTY_KEY, 0, savedBefore, {
      LIMIT: { offset: 0, count: limit },
    });
    return members
      .map((m) => m.split("|"))
      .filter((p) => p.length === 2 && p[0] && p[1])
      .map(([studentId, testId]) => ({ studentId, testId }));
  }

  /** The full copy, or null when there is none. */
  async read(studentId: string, testId: string): Promise<AutosaveSnapshot | null> {
    const k = keysFor(studentId, testId);
    const [meta, q, qseq] = (await this.client(studentId)
      .multi()
      .hGetAll(k.meta)
      .hGetAll(k.q)
      .hGetAll(k.qseq)
      .exec()) as unknown as Record<string, string>[];
    if (!meta || !meta.seq) return null;

    const questions = new Map<string, AutosaveQuestion & { seq: number }>();
    for (const [id, json] of Object.entries(q ?? {})) {
      try {
        questions.set(id, { ...JSON.parse(json), seq: Number(qseq?.[id] ?? 0) });
      } catch {
        // skip a corrupt entry rather than failing the whole read
      }
    }
    return {
      seq: Number(meta.seq),
      flushedSeq: Number(meta.flushedSeq ?? 0),
      submitted: meta.submitted === "1",
      meta: {
        paperId: meta.paperId,
        timeLeft: Number(meta.timeLeft),
        activeSection: meta.activeSection || null,
        activeQuestionId: meta.activeQuestionId || null,
        state: meta.state,
        updatedAt: Number(meta.updatedAt ?? 0),
      },
      questions,
    };
  }

  /** Returns true if everything saved so far is now in the DB. */
  async markFlushed(studentId: string, testId: string, seq: number, now: number = Date.now()): Promise<boolean> {
    const r = await MARK_FLUSHED.run(this.client(studentId), [keysFor(studentId, testId).meta], [seq, now]);
    return Number(r) === 1;
  }

  /** Serialises DB writes for one test. Returns a release function, or null if busy. */
  async lock(studentId: string, testId: string): Promise<(() => Promise<void>) | null> {
    const client = this.client(studentId);
    const key = keysFor(studentId, testId).lock;
    const token = randomUUID();
    const ok = await client.set(key, token, { NX: true, PX: FLUSH_LOCK_MS });
    if (ok !== "OK") return null;
    return async () => {
      await UNLOCK.run(client, [key], [token]).catch(() => {});
    };
  }

  /**
   * Called when the test is submitted: drops the answers (the submit carries
   * all of them) and blocks later autosaves from recreating the copy.
   */
  async markSubmitted(studentId: string, testId: string) {
    const k = keysFor(studentId, testId);
    await this.client(studentId)
      .multi()
      .del([k.q, k.qseq])
      .hSet(k.meta, "submitted", "1")
      .expire(k.meta, TTL_SECONDS)
      .exec();
  }
}

export const autosaveStore = new AutosaveStore();
