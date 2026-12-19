import { createHash } from "crypto";
import { getEmbedding } from "./embedding";
import { questionRedisclient } from "../lib/redis";
import { SYLLABUS_DATA, SyllabusGroup, Chapter, Subject } from "./chapter"; 

// ==========================================
// 1. MATHEMATICAL UTILITIES
// ==========================================

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return 0;

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * FIXED TOKENIZER:
 * Added "chemistry", "physics", "mathematics" to stopWords.
 * This prevents "Environmental Chemistry" from winning just because the query says "Chemistry".
 */
function tokenize(text: string): Set<string> {
  const stopWords = new Set([
    "the", "and", "is", "of", "in", "to", "for", "with", "on", "at", "by", "from", 
    "chapter", "class", "question", "questions", "topic",
    // 🛑 CRITICAL FIX: Ignore subject names in keyword matching
    "physics", "chemistry", "mathematics", "maths", "math" 
  ]);

  const tokens = text
    .toLowerCase()
    .replace(/[^\w\s]/g, "") // Remove punctuation
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopWords.has(w));
  
  return new Set(tokens);
}

// ==========================================
// 2. SEARCH ENGINE (HYBRID LOGIC)
// ==========================================

interface IndexedChapter extends Chapter {
  subject: Subject;
  group: string;
  embedding: number[]; 
  searchContext: string;
}

// ── Embedding caches (plan step 4.5) ─────────────────────────────────────────
// Before: every new process (each deploy, each restart, and every bulk
// upload) asked Nomic for all ~100 chapter embeddings again, ~10 s each time.
// Now they are kept in Redis (one hash, field = hash of the exact text sent),
// so Nomic is asked only for chapters whose text changed. Query embeddings
// are cached by normalised text (in memory + Redis). Redis errors fall back
// to Nomic, as before.
const EMBED_MODEL_TAG = "nomic-embed-text-v1.5|search_document"; // change => new cache
const CHAPTER_EMB_KEY = "search:chapterEmbeddings:v1";
const QUERY_EMB_PREFIX = "search:queryEmbedding:v1:";
const CACHE_TTL_SEC = 30 * 86400;
const QUERY_LRU_MAX = 1000;
const RETRY_MISSING_MS = 60_000;

const textHash = (text: string) =>
  createHash("sha1").update(EMBED_MODEL_TAG + "\n" + text).digest("hex");

/** Lower case, single spaces: "  Mole  Concept" and "mole concept" share one embedding. */
export function normaliseQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, " ").trim();
}

type Task = { pos: number; group: SyllabusGroup; chapter: Chapter; richText: string };

export class ChapterSearchEngine {
  private index: (IndexedChapter & { pos: number })[] = [];
  private isInitialized = false;
  private initPromise: Promise<void> | null = null;
  private missing: Task[] = [];
  private retryAt = 0;
  private filling = false;
  private queryCache = new Map<string, number[]>();
  /** Nomic calls made by this instance (for tests and logs). */
  nomicCalls = 0;

  constructor(private redis: () => any = () => questionRedisclient) {}

  /**
   * Builds the index once per process. Concurrent callers share one build
   * (before, two early searches each built it and every chapter was listed
   * twice).
   */
  async initialize() {
    if (this.isInitialized) return;
    if (!this.initPromise) {
      this.initPromise = this.build().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  private async build() {
    console.log("Initializing Search Index...");
    const startTime = Date.now();
    const tasks: Task[] = [];

    for (const group of SYLLABUS_DATA) {
      for (const chapter of group.chapters) {
        const richText = `
      Subject: ${group.subject}. 
      Chapter: ${chapter.name}. 
      Keywords: ${chapter.keywords?.join(", ") || ""}. 
      Description: ${chapter.description}
    `.replace(/\s+/g, ' ').trim();
        tasks.push({ pos: tasks.length, group, chapter, richText });
      }
    }

    // 1. Everything already in Redis.
    let stored: (string | null)[] = tasks.map(() => null);
    try {
      stored = await this.redis().hmGet(CHAPTER_EMB_KEY, tasks.map((t) => textHash(t.richText)));
      await this.redis().expire(CHAPTER_EMB_KEY, CACHE_TTL_SEC);
    } catch (err: any) {
      console.error("Search index: Redis read failed, asking Nomic:", err?.message ?? err);
    }
    const toEmbed: Task[] = [];
    tasks.forEach((t, i) => {
      const vec = stored[i] ? (JSON.parse(stored[i] as string) as number[]) : null;
      if (vec && vec.length > 0) this.addToIndex(t, vec);
      else toEmbed.push(t);
    });

    // 2. The rest from Nomic (as before: 5 at a time, 500 ms apart).
    this.missing = await this.embedChapters(toEmbed);
    this.retryAt = Date.now() + RETRY_MISSING_MS;

    this.isInitialized = true;
    console.info(
      `Index Ready! Loaded ${this.index.length} chapters (${tasks.length - toEmbed.length} from cache, ` +
        `${toEmbed.length - this.missing.length} from Nomic, ${this.missing.length} failed) in ${(Date.now() - startTime) / 1000}s`,
    );
  }

  /** Embeds chapters with Nomic, stores them, returns the ones that failed. */
  private async embedChapters(tasks: Task[]): Promise<Task[]> {
    const failed: Task[] = [];
    const BATCH_SIZE = 5;
    for (let i = 0; i < tasks.length; i += BATCH_SIZE) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 500)); // 500ms delay between batches
      const chunk = tasks.slice(i, i + BATCH_SIZE);
      const vectors = await Promise.all(chunk.map((t) => this.nomic(t.richText)));
      const toStore: Record<string, string> = {};
      chunk.forEach((t, j) => {
        if (vectors[j].length > 0) {
          this.addToIndex(t, vectors[j]);
          toStore[textHash(t.richText)] = JSON.stringify(vectors[j]);
        } else failed.push(t);
      });
      if (Object.keys(toStore).length) {
        try {
          await this.redis().multi().hSet(CHAPTER_EMB_KEY, toStore).expire(CHAPTER_EMB_KEY, CACHE_TTL_SEC).exec();
        } catch (err: any) {
          console.error("Search index: Redis write failed:", err?.message ?? err);
        }
      }
    }
    return failed;
  }

  private addToIndex(t: Task, embedding: number[]) {
    this.index.push({
      ...t.chapter,
      subject: t.group.subject,
      group: t.group.group,
      embedding,
      searchContext: t.richText.toLowerCase(),
      pos: t.pos,
    });
    // Syllabus order, so ties rank the same in every process.
    this.index.sort((a, b) => a.pos - b.pos);
  }

  /**
   * Chapters Nomic failed on at startup used to be missing until the next
   * restart. Now they are retried in the background, at most once a minute.
   */
  private retryMissing() {
    if (!this.missing.length || this.filling || Date.now() < this.retryAt) return;
    this.filling = true;
    this.retryAt = Date.now() + RETRY_MISSING_MS;
    this.embedChapters(this.missing)
      .then((failed) => { this.missing = failed; })
      .catch(() => {})
      .finally(() => { this.filling = false; });
  }

  private async nomic(text: string): Promise<number[]> {
    this.nomicCalls++;
    return getEmbedding(text);
  }

  /** Embedding of a search query: memory, then Redis, then Nomic. */
  private async queryEmbedding(query: string): Promise<number[]> {
    const text = normaliseQuery(query);
    const hit = this.queryCache.get(text);
    if (hit) {
      this.queryCache.delete(text); // LRU: move to the end
      this.queryCache.set(text, hit);
      return hit;
    }
    const key = QUERY_EMB_PREFIX + textHash(text);
    let vec: number[] | null = null;
    try {
      const raw = await this.redis().get(key);
      if (raw) vec = JSON.parse(raw);
    } catch (err: any) {
      console.error("Search: Redis read failed, asking Nomic:", err?.message ?? err);
    }
    if (!vec || vec.length === 0) {
      vec = await this.nomic(text);
      if (vec.length === 0) return vec; // failed: don't cache
      try {
        await this.redis().setEx(key, CACHE_TTL_SEC, JSON.stringify(vec));
      } catch (err: any) {
        console.error("Search: Redis write failed:", err?.message ?? err);
      }
    }
    this.queryCache.set(text, vec);
    if (this.queryCache.size > QUERY_LRU_MAX) this.queryCache.delete(this.queryCache.keys().next().value as string);
    return vec;
  }

  async findChapter(query: string, limit: number = 3) {
    if (!this.isInitialized) {
        console.warn("Search Engine not initialized. Calling initialize() now...");
        await this.initialize();
    }
    this.retryMissing();

    const queryEmbedding = await this.queryEmbedding(query);
    const queryTokens = tokenize(query);

    const results = this.index.map(chapter => {
      
      // 1. Vector Score (Meaning)
      const vectorScore = cosineSimilarity(queryEmbedding, chapter.embedding);

      // 2. Keyword Score (Exact Matches)
      let keywordMatches = 0;
      
      // A. Subject Check (Hard Filter Bonus)
      // We manually check if the query mentions the subject, but we DON'T use the tokenizer for this specific check
      // to avoid the "Environmental Chemistry" trap.
      const lowerQuery = query.toLowerCase();
      if (lowerQuery.includes(chapter.subject.toLowerCase())) {
          keywordMatches += 3; 
      }

      // B. Name Match (The most important)
      tokenize(chapter.name).forEach(t => { 
          if (queryTokens.has(t)) keywordMatches += 5; // Boosted this up
      });

      // C. Keyword/Description Match
      if (chapter.keywords) {
        chapter.keywords.forEach(k => {
            // Tokenize the keyword phrase (e.g. "mole concept")
            tokenize(k).forEach(t => {
                if (queryTokens.has(t)) keywordMatches += 3;
            });
        });
      }

      // Normalize Keyword Score (Max 1.0)
      const keywordScore = Math.min(keywordMatches / 15, 1.0);

      // 3. Final Score
      const finalScore = (vectorScore * 0.6) + (keywordScore * 0.4);

      return {
        ...chapter,
        matchDetails: {
            vector: vectorScore.toFixed(2),
            keyword: keywordScore.toFixed(2),
            total: finalScore.toFixed(2)
        },
        score: finalScore
      };
    });

    return results
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

export const searchEngine = new ChapterSearchEngine();