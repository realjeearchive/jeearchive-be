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
// in the DB (every autosave is flushed), so expiry only drops a cache.
const TTL_SECONDS = 48 * 3600;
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
// (questionId, json) pairs. Returns the new seq, or -1 if already submitted.
const SAVE = new RedisScript(`
if redis.call("HGET", KEYS[3], "submitted") == "1" then return -1 end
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
return seq
`);

// Raise flushedSeq to ARGV[1] if it is higher (never lowers it).
const MARK_FLUSHED = new RedisScript(`
if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
local cur = tonumber(redis.call("HGET", KEYS[1], "flushedSeq") or "0")
local seq = tonumber(ARGV[1])
if seq > cur then redis.call("HSET", KEYS[1], "flushedSeq", seq) end
return 1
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
    const k = keysFor(studentId, testId);
    const metaPairs: (string | number)[] = [
      "paperId", meta.paperId ?? "",
      "timeLeft", Number(meta.timeLeft ?? 0),
      "activeSection", meta.activeSection ?? "",
      "activeQuestionId", meta.activeQuestionId ?? "",
      "state", meta.state ?? "IN_PROGRESS",
      "updatedAt", Date.now(),
    ];
    const args: (string | number)[] = [TTL_SECONDS, metaPairs.length / 2, ...metaPairs];
    for (const q of questions) args.push(q.questionId, JSON.stringify(q));
    const seq = Number(await SAVE.run(this.client(studentId), [k.q, k.qseq, k.meta], args));
    return seq < 0 ? null : seq;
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

  async markFlushed(studentId: string, testId: string, seq: number) {
    await MARK_FLUSHED.run(this.client(studentId), [keysFor(studentId, testId).meta], [seq]);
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
