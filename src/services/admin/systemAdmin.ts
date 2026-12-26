// =================================================================
// services/admin/systemAdmin.ts
// The admin's Tools page (phase 4): is everything up, how many emails went
// out today, background jobs waiting or failed, and the fixes that used to
// need a script (retry failed jobs, clear a cache).
// Never returns connection URLs or anything secret.
// =================================================================

import { ExamName, PrismaClient } from "@prisma/client";
import { database } from "../../lib/database";
import { questionRedisclient, redisConfig, stateRedis } from "../../lib/redis";
import { rabbitMQClient } from "../../rabbitmq/connection/rabbitmq-connection";
import { isWorkQueue, listDeadLetters, redriveDeadLetters } from "../../rabbitmq/deadLetters";
import { dlqName, RETRY_DELAYS_MS, retryExchangeName, WORK_QUEUES } from "../../rabbitmq/topology";
import { brevoDailyCapacity } from "../brevoService";
import { emailCountsToday } from "../emailCounter";
import { paperListCache } from "../paperListCache";
import { questionMetaCache } from "../questionMetaCache";
import { clearPaperCaches } from "./adminCache";
import { AdminError, badRequest, notFound } from "./errors";
import { notificationAdmin } from "./notificationAdmin";

export type CheckState = "ok" | "warning" | "down";

/** What each background job does, in the admin's words. */
export const QUEUES: Record<string, { label: string; what: string }> = {
  email_queue: { label: "Emails", what: "Sign-in codes, password resets, replies and announcements" },
  testEvalution_queue: { label: "Test scoring", what: "Scores a test when it's submitted" },
  updateTestDetails_queue: { label: "Test autosave", what: "Saves answers while a test is going on" },
  submitChapterAttempt_queue: { label: "Practice", what: "Saves practice answers" },
  streak_update_queue: { label: "Streaks", what: "Updates daily streaks" },
  emailAdding_queue: { label: "Mailing list", what: "Adds new emails to the mailing list" },
};

/** Warn when this share of the day's email limit is used. */
const EMAIL_WARN_AT = 0.8;
/** A retry moves at most this many jobs; press again for more. */
const RETRY_MAX = 500;

type QueueCount = { messages: number; consumers: number } | null;

const ms = (from: number) => Math.round(performance.now() - from);

export class SystemAdminService {
  constructor(private db: PrismaClient) {}

  private async database() {
    const t = performance.now();
    try {
      await this.db.$queryRaw`SELECT 1`;
      return { id: "database", label: "Database", state: "ok" as CheckState, detail: `Answered in ${ms(t)} ms` };
    } catch {
      return { id: "database", label: "Database", state: "down" as CheckState, detail: "Not answering" };
    }
  }

  private async redis(id: string, label: string, client: typeof stateRedis) {
    if (!client.isReady) return { id, label, state: "down" as CheckState, detail: "Not connected" };
    try {
      const info = await client.info("memory");
      const pick = (k: string) => new RegExp(`^${k}:(.*)$`, "m").exec(info)?.[1]?.trim();
      const used = pick("used_memory_human");
      const max = pick("maxmemory_human");
      const usedBytes = Number(pick("used_memory") ?? 0);
      const maxBytes = Number(pick("maxmemory") ?? 0);
      const full = maxBytes > 0 && usedBytes / maxBytes >= 0.9;
      return {
        id, label,
        state: (full ? "warning" : "ok") as CheckState,
        detail: maxBytes > 0 ? `${used} of ${max} used` : `${used} used`,
      };
    } catch {
      return { id, label, state: "down" as CheckState, detail: "Not answering" };
    }
  }

  /** Message and listener counts per queue; null for the lot when RabbitMQ is down. */
  private async queueCounts(): Promise<Record<string, QueueCount> | null> {
    if (!rabbitMQClient.isConnected()) {
      // This process may not have needed RabbitMQ yet: connect for next time,
      // but don't make the page wait (a reconnect can take a minute).
      void rabbitMQClient.getChannel().catch(() => {});
      return null;
    }
    try {
      const stats = await rabbitMQClient.queueStats();
      if ("error" in stats) return null;
      const out: Record<string, QueueCount> = {};
      for (const [name, v] of Object.entries(stats)) out[name] = typeof v === "object" && v ? (v as QueueCount) : null;
      return out;
    } catch {
      return null;
    }
  }

  async status(now = new Date()) {
    const [db, state, questions, counts, emails, broadcast] = await Promise.all([
      this.database(),
      this.redis("redis-state", "Sign-ins and progress (Redis)", stateRedis),
      this.redis("redis-questions", "Question cache (Redis)", questionRedisclient),
      this.queueCounts(),
      emailCountsToday(now),
      notificationAdmin.emailToday(now).catch(() => null),
    ]);

    const names = Object.keys(WORK_QUEUES);
    const queues = names.map((name) => {
      const q = counts?.[name] ?? null;
      const dlq = counts?.[dlqName(name)] ?? null;
      return {
        name,
        label: QUEUES[name]?.label ?? name,
        what: QUEUES[name]?.what ?? "",
        waiting: q?.messages ?? null,
        listening: q ? q.consumers > 0 : null,
        failed: dlq?.messages ?? null,
      };
    });
    const retrying = counts
      ? RETRY_DELAYS_MS.reduce((n, d) => n + (counts[retryExchangeName(d)]?.messages ?? 0), 0)
      : null;

    const listening = queues.filter((q) => q.listening).length;
    const failed = queues.reduce((n, q) => n + (q.failed ?? 0), 0);
    const checks = [
      db,
      state,
      questions,
      counts
        ? {
            id: "queue", label: "Job queue (RabbitMQ)",
            state: (failed > 0 ? "warning" : "ok") as CheckState,
            detail: failed > 0 ? `${failed} failed job${failed === 1 ? "" : "s"} waiting for you` : "No failed jobs",
          }
        : { id: "queue", label: "Job queue (RabbitMQ)", state: "down" as CheckState, detail: "Not reachable" },
      counts
        ? {
            id: "worker", label: "Background worker",
            state: (listening === names.length ? "ok" : listening === 0 ? "down" : "warning") as CheckState,
            detail: listening === 0 ? "Not running: jobs wait until it starts" : `Running ${listening} of ${names.length} jobs`,
          }
        : { id: "worker", label: "Background worker", state: "down" as CheckState, detail: "Unknown while the job queue is down" },
    ];

    const capacity = brevoDailyCapacity();
    const sent = emails?.sent ?? null;
    return {
      checks,
      email: {
        sent,
        failed: emails?.failed ?? null,
        capacity,
        state: (sent !== null && capacity > 0 && sent / capacity >= EMAIL_WARN_AT ? "warning" : "ok") as CheckState,
        announcements: broadcast ? { sent: broadcast.sentToday, perDay: broadcast.perDay } : null,
      },
      queues,
      retrying,
      at: now.toISOString(),
    };
  }

  private queue(name: unknown): string {
    if (!isWorkQueue(name)) throw notFound("Job type");
    return name;
  }

  private unreachable(err: any): never {
    if (err instanceof AdminError) throw err;
    console.error("[admin] job queue:", err?.message ?? err);
    throw new AdminError(503, "The job queue isn't reachable right now. Try again in a minute.", "QUEUE_DOWN");
  }

  /** The oldest failed jobs of one kind (up to 20), with why they failed. */
  async failed(name: unknown) {
    const queue = this.queue(name);
    try {
      const { count, items } = await listDeadLetters(queue, 20);
      return { queue, label: QUEUES[queue]?.label ?? queue, count, items };
    } catch (err) {
      this.unreachable(err);
    }
  }

  /** Sends failed jobs back for one more try (steps already done are skipped). */
  async retry(name: unknown) {
    const queue = this.queue(name);
    try {
      const { moved, left } = await redriveDeadLetters(queue, RETRY_MAX);
      return { queue, label: QUEUES[queue]?.label ?? queue, moved, left };
    } catch (err) {
      this.unreachable(err);
    }
  }

  /**
   * Clears cached copies so students get fresh data. Admin edits already do
   * this; it is for a change made another way (a script, the database).
   *   { paperId } – that paper's questions and the paper lists
   *   {}          – every paper list, the exam list and question counts
   */
  async clearCache(body: { paperId?: unknown }) {
    if (body?.paperId !== undefined) {
      if (typeof body.paperId !== "string" || !body.paperId.trim()) throw badRequest("Pick a paper.");
      const paperId = body.paperId.trim();
      const paper = await this.db.papers.findUnique({ where: { id: paperId }, select: { id: true } });
      if (!paper) throw notFound("Paper");
      const chapters = await this.db.questions.findMany({ where: { paperId }, select: { chapterId: true }, distinct: ["chapterId"] });
      await clearPaperCaches(paperId, chapters.map((c) => c.chapterId));
      return { cleared: "paper" as const, paperId };
    }
    await Promise.all([
      paperListCache.invalidate(),
      questionMetaCache.invalidate(),
      questionRedisclient
        .del([redisConfig.getRedisExamList(), ...Object.values(ExamName).map((e) => redisConfig.getRedisExamId(e))])
        .catch(() => 0),
    ]);
    return { cleared: "lists" as const, paperId: null };
  }
}

export const systemAdmin = new SystemAdminService(database);
