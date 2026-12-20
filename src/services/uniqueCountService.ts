import * as redis from "redis";
import { RedisClientType } from "redis";
import { questionBitMapRedisclient } from "../lib/redis";
import { database } from "../lib/database";
import { PrismaClient } from "@prisma/client";
import { BitmapCheckResult, SeenQuestionsResult } from "../types/uniqueQuestion.types";
import { streakCacheService } from "./streakCacheService";
import { RedisScript } from "../lib/redisScript";
import { BITMAP_TTL_SEC } from "../config/redisTtl";

// ─── Bitmap helpers (step 4.3) ────────────────────────────────────────────────
// Redis bit offset i is bit (7 - i % 8) of byte i / 8 (most significant first).
export function isBitSet(bitmap: Buffer, bitIndex: number): boolean {
  const byte = bitIndex >> 3;
  return byte < bitmap.length && (bitmap[byte] & (0x80 >> (bitIndex & 7))) !== 0;
}

export function countSetBits(bitmap: Buffer): number {
  let n = 0;
  for (let i = 0; i < bitmap.length; i++) {
    let b = bitmap[i];
    while (b) {
      b &= b - 1;
      n++;
    }
  }
  return n;
}

// Student bitmaps are a copy of DB data (correct answers), so they get a TTL
// (step 5.1), renewed on every write. A missing bitmap is rebuilt from the DB.
export { BITMAP_TTL_SEC };

// KEYS: bitmap. ARGV: ttl, "1" = write even if the key is missing, offsets...
// Returns the previous bits, or {-1} when the bitmap is missing (caller
// rebuilds it from the DB first, then calls again with "1").
const MARK = new RedisScript(`
if ARGV[2] ~= "1" and redis.call("EXISTS", KEYS[1]) == 0 then return {-1} end
local out = {}
for i = 3, #ARGV do out[#out + 1] = redis.call("SETBIT", KEYS[1], tonumber(ARGV[i]), 1) end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
return out
`);

// KEYS: index hash, counter. ARGV: questionId. Returns its bit index.
const REGISTER = new RedisScript(`
local idx = redis.call("HGET", KEYS[1], ARGV[1])
if idx then return tonumber(idx) end
idx = redis.call("INCR", KEYS[2])
redis.call("HSET", KEYS[1], ARGV[1], idx)
return idx
`);

// ─── Registry ─────────────────────────────────────────────────────────────────

/**
 * QuestionBitmapRegistry
 *
 * Manages a stable questionId → bit-index mapping and exposes
 * per-student Redis bitmap operations to track unique question attempts.
 *
 * Memory cost: 375 bytes per student (for 3000 questions) vs ~108KB with Sets.
 *
 * Key design rules:
 * - The index map is loaded ONCE at startup from Postgres, held in memory.
 * - New questions are always APPENDED — never reordered.
 * - The counter lives in Redis so it survives server restarts.
 * - Redis key per student: `${studentId}:seenQuestions`
 */
class QuestionBitmapRegistry {
  private redis: RedisClientType;
  private db: PrismaClient;

  // In-memory maps
  private questionToIndex: Map<string, number> = new Map();
  private indexToQuestion: Map<number, string> = new Map();
  private loaded = false;

  // Redis keys
  private readonly COUNTER_KEY = "questionBitmap:counter";
  private readonly MAP_HASH_KEY = "questionBitmap:indexMap";

  constructor(redisClient: RedisClientType, database: PrismaClient) {
    this.redis = redisClient;
    this.db = database;
  }

  // ── INITIALISATION ──────────────────────────────────────────────────────────

  async load(): Promise<void> {
    if (this.loaded) return;

    console.info("[QuestionBitmapRegistry] Loading question index...");

    const questions = await this.db.questions.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    });

    if (questions.length === 0) {
      console.warn("[QuestionBitmapRegistry] No questions found in DB.");
      this.loaded = true;
      return;
    }

    const existingMap = await this.redis.hGetAll(this.MAP_HASH_KEY);
    const hasExistingMap = Object.keys(existingMap).length > 0;

    if (hasExistingMap) {
      for (const [questionId, indexStr] of Object.entries(existingMap)) {
        const index = parseInt(indexStr, 10);
        this.questionToIndex.set(questionId, index);
        this.indexToQuestion.set(index, questionId);
      }
      console.info(
        `[QuestionBitmapRegistry] Restored ${this.questionToIndex.size} questions from Redis.`
      );
    } else {
      const pipeline = this.redis.multi();

      questions.forEach((q, index) => {
        this.questionToIndex.set(q.id, index);
        this.indexToQuestion.set(index, q.id);
        pipeline.hSet(this.MAP_HASH_KEY, q.id, index.toString());
      });

      pipeline.set(this.COUNTER_KEY, (questions.length - 1).toString());
      await pipeline.exec();

      console.info(
        `[QuestionBitmapRegistry] Built fresh index for ${questions.length} questions.`
      );
    }

    this.loaded = true;
  }

  // ── REGISTER NEW QUESTION ───────────────────────────────────────────────────

  async registerNewQuestion(questionId: string): Promise<number> {
    this.ensureLoaded();

    if (this.questionToIndex.has(questionId)) {
      return this.questionToIndex.get(questionId)!;
    }

    // Atomic (step 4.3): reuse the index if another process already
    // registered this question. Before, two processes each took a new index
    // for the same question, so its bits were split between two offsets.
    const newIndex = Number(
      await REGISTER.run(this.redis, [this.MAP_HASH_KEY, this.COUNTER_KEY], [questionId]),
    );

    this.questionToIndex.set(questionId, newIndex);
    this.indexToQuestion.set(newIndex, questionId);

    console.info(
      `[QuestionBitmapRegistry] Registered new question ${questionId} at bit index ${newIndex}.`
    );

    return newIndex;
  }

  // ── BITMAP OPERATIONS (per student) ─────────────────────────────────────────

  async markAttempted(
    studentId: string,
    questionId: string
  ): Promise<BitmapCheckResult> {
    this.ensureLoaded();

    let bitIndex = this.questionToIndex.get(questionId);
    if (bitIndex === undefined) {
      bitIndex = await this.registerNewQuestion(questionId);
    }

    const [previousValue] = await this.setBits(studentId, [bitIndex]);
    const isFirstAttempt = previousValue === 0;

    // Update streak for EVERY question solved (even if not unique)
    streakCacheService.incrementActivity(studentId, 1).catch(err => console.error("[Streak] Error updating:", err));

    return { isFirstAttempt, bitIndex };
  }

  async markAttemptedBatch(
    studentId: string,
    questionIds: string[]
  ): Promise<Map<string, BitmapCheckResult>> {
    this.ensureLoaded();

    if (questionIds.length === 0) return new Map();

    const results = new Map<string, BitmapCheckResult>();
    const indexedQuestions: { questionId: string; bitIndex: number }[] = [];

    for (const questionId of questionIds) {
      let bitIndex = this.questionToIndex.get(questionId);
      if (bitIndex === undefined) {
        bitIndex = await this.registerNewQuestion(questionId);
      }
      indexedQuestions.push({ questionId, bitIndex });
    }

    // All SETBITs in one script call; previous bit states come back in order.
    const previousBits = await this.setBits(studentId, indexedQuestions.map((q) => q.bitIndex));

    // Map results back to questionIds, routing through unknown to satisfy TS strict mode
    indexedQuestions.forEach(({ questionId, bitIndex }, i) => {
      const previousValue = previousBits[i] as unknown as number;
      const isFirstAttempt = previousValue === 0;
      results.set(questionId, { isFirstAttempt, bitIndex });
    });

    // Update streak for ALL questions in the batch (even if not unique)
    if (indexedQuestions.length > 0) {
      streakCacheService.incrementActivity(studentId, indexedQuestions.length).catch(err => console.error("[Streak] Error updating batch:", err));
    }

    return results;
  }

  async hasAttempted(studentId: string, questionId: string): Promise<boolean> {
    this.ensureLoaded();

    const bitIndex = this.questionToIndex.get(questionId);
    if (bitIndex === undefined) return false;

    const key = this.studentKey(studentId);
    
    // Cold start logic
    const keyExists = await this.redis.exists(key);
    if (!keyExists) {
      await this.syncFromDB(studentId);
    }

    const bit = await this.redis.getBit(key, bitIndex);
    return bit === 1;
  }

  async getUniqueAttemptCount(studentId: string): Promise<number> {
    this.ensureLoaded();
    return await this.redis.bitCount(this.studentKey(studentId));
  }

  async getAttemptedQuestionIds(
    studentId: string
  ): Promise<SeenQuestionsResult> {
    this.ensureLoaded();

    const key = this.studentKey(studentId);

    // Step 4.3: read the whole bitmap with ONE GET (a few hundred bytes) and
    // decode it here. Before: EXISTS + BITCOUNT + one GETBIT per known
    // question (3,000+ commands) on every chapter page and dashboard.
    let bitmap = await this.readBitmap(key);

    // Cold start: no bitmap yet, rebuild it from the DB (as before).
    if (bitmap === null) {
      console.log(`[QuestionBitmapRegistry] Cold start triggered for student ${studentId}`);
      await this.syncFromDB(studentId);
      bitmap = await this.readBitmap(key);
    }

    const totalUnique = bitmap ? countSetBits(bitmap) : 0; // same as BITCOUNT
    if (!bitmap || totalUnique === 0) return { totalUnique: 0, questionIds: [] };

    const questionIds: string[] = [];
    // Same order as before: the registry's insertion order.
    for (const [bitIndex, qId] of this.indexToQuestion) {
      if (isBitSet(bitmap, bitIndex)) questionIds.push(qId);
    }

    return { totalUnique, questionIds };
  }

  /** The student's bitmap as raw bytes, or null if the key doesn't exist. */
  private async readBitmap(key: string): Promise<Buffer | null> {
    const raw = await (this.redis as any)
      .withTypeMapping({ [redis.RESP_TYPES.BLOB_STRING]: Buffer })
      .get(key);
    if (raw === null || raw === undefined) return null;
    // A text reply would have lost bytes >= 0x80: fail loudly, never guess.
    if (!Buffer.isBuffer(raw)) throw new Error("[QuestionBitmapRegistry] bitmap GET did not return bytes");
    return raw;
  }

  // ── RECONCILIATION ───────────────────────────────────────────────────────────

  async syncFromDB(studentId: string): Promise<void> {
    this.ensureLoaded();

    const [testAttempts, chapterAttempts] = await Promise.all([
      this.db.testQuestionAttemptStatus.findMany({
        // Bonus questions are "correct" for everyone (step 7.5): not solved.
        where: { studentId, isCorrect: true, questions: { isBonus: false } },
        select: { questionId: true },
        distinct: ["questionId"],
      }),
      this.db.chapterWiseQuestionAttemptStatus.findMany({
        where: { studentId, isCorrect: true },
        select: { questionId: true },
        distinct: ["questionId"],
      }),
    ]);

    const allIds = new Set([
      ...testAttempts.map((a) => a.questionId),
      ...chapterAttempts.map((a) => a.questionId),
    ]);

    const key = this.studentKey(studentId);
    const pipeline = this.redis.multi();

    // We do NOT delete the key here, ensuring real-time answers stay intact
    if (allIds.size > 0) {
      for (const questionId of allIds) {
        const bitIndex = this.questionToIndex.get(questionId);
        if (bitIndex !== undefined) {
          pipeline.setBit(key, bitIndex, 1);
        }
      }
    }

    pipeline.expire(key, BITMAP_TTL_SEC); // no-op if nothing was set
    await pipeline.exec();

    console.log(
      `[QuestionBitmapRegistry] Synced ${allIds.size} unique questions for student ${studentId}.`
    );
  }

  /**
   * Sets bits and renews the TTL. If the bitmap is missing (expired, or lost
   * on a Redis restart) it is rebuilt from the DB first. Before step 5.1 the
   * write created a bitmap holding only this answer, and since the key then
   * existed, the rebuild never ran: the student's solved count dropped.
   */
  private async setBits(studentId: string, offsets: number[]): Promise<number[]> {
    const key = this.studentKey(studentId);
    let prev: any[] = await MARK.run(this.redis, [key], [BITMAP_TTL_SEC, "0", ...offsets]);
    if (Number(prev[0]) === -1) {
      await this.syncFromDB(studentId);
      prev = await MARK.run(this.redis, [key], [BITMAP_TTL_SEC, "1", ...offsets]);
    }
    return prev.map(Number);
  }

  async clearStudentBitmap(studentId: string): Promise<void> {
    await this.redis.del(this.studentKey(studentId));
    console.log(
      `[QuestionBitmapRegistry] Cleared bitmap for student ${studentId}.`
    );
  }

  // ── LOOKUP HELPERS ───────────────────────────────────────────────────────────

  getIndex(questionId: string): number | undefined {
    return this.questionToIndex.get(questionId);
  }

  getQuestionId(index: number): string | undefined {
    return this.indexToQuestion.get(index);
  }

  getTotalRegisteredQuestions(): number {
    return this.questionToIndex.size;
  }

  // ── PRIVATE HELPERS ──────────────────────────────────────────────────────────

  private studentKey(studentId: string): string {
    return `${studentId}:seenQuestions`;
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      throw new Error(
        "[QuestionBitmapRegistry] Registry not loaded. Call load() at server startup first."
      );
    }
  }
}

// ─── Singleton Export ─────────────────────────────────────────────────────────
export const questionBitmapRegistry = new QuestionBitmapRegistry(
  questionBitMapRedisclient,
  database
);