import "../lib/logSetup"; // must stay first (step 4.6)
// =================================================================
// worker/index.ts: ONE worker process for every background job (step 6.1).
//
// Before: 6 entry files (emailWorker, emailAddingWorker, updateTestDetails,
// testEvalution, submitChapterAttempt, watchdog), each its own Node process,
// RabbitMQ connection and health server (~80-120 MB RAM each).
//
// WORKERS picks the jobs (comma list; default: all):
//   eval      test analytics after submit      (test_evaluation queue)
//   autosave  autosave DB writes + sweep       (update_test_details queue)
//   practice  practice DB writes + sweep       (submit_chapter_attempt queue)
//   email     emails + announcement drip       (email queue)
//   emailAdd  notification rows for emails     (email_adding queue)
//   watchdog  streak DB sync + analytics retry (streak queue)
// e.g. WORKERS=eval,email. One health server: WORKER_PORT, else PORT.
// The old npm scripts (start:prod:worker:email, ...) now start this file
// with one job each, so existing services keep working unchanged.
// =================================================================
import express from "express";
import { metrics, metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../rabbitmq/topology";
import { waitForRedis } from "../lib/redisBootstrap";
import { track, waitForIdle, inFlightCount } from "../lib/inFlight";
import { closeHttpServer, closeSharedClients, installShutdown } from "../lib/shutdown";
import { stopConsumers } from "../rabbitmq/consumerRunner";
import { flushErrorTracking, initErrorTracking, reportAlert } from "../lib/errorTracking";
import { evaluateQueues, newAlertState } from "../lib/queueAlerts";
import {
  EMAIL_ADDING_WORKER_PORT,
  EMAIL_WORKER_PORT,
  EVALUATION_WORKER_PORT,
  SUBMIT_CHAPTER_WISE_PORT,
  UPDATE_WORKER_PORT,
  WATCHDOG_PORT,
} from "../config/env";

export const ALL_JOBS = ["eval", "autosave", "practice", "email", "emailAdd", "watchdog"] as const;
export type Job = (typeof ALL_JOBS)[number];

/** Parses WORKERS. Unknown names are an error (a typo must not silently run nothing). */
export function parseJobs(raw: string | undefined): Job[] {
  if (!raw || !raw.trim() || raw.trim() === "all") return [...ALL_JOBS];
  const names = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(ALL_JOBS as readonly string[]).includes(n));
  if (unknown.length) throw new Error(`WORKERS has unknown job(s): ${unknown.join(", ")}. Known: ${ALL_JOBS.join(", ")}`);
  return [...new Set(names)] as Job[];
}

// Port each old single-job process used, so a service started with one job
// keeps listening where its health check expects.
const LEGACY_PORT: Record<Job, string | undefined> = {
  eval: EVALUATION_WORKER_PORT,
  autosave: UPDATE_WORKER_PORT,
  practice: SUBMIT_CHAPTER_WISE_PORT,
  email: EMAIL_WORKER_PORT,
  emailAdd: EMAIL_ADDING_WORKER_PORT,
  watchdog: WATCHDOG_PORT,
};

export function healthPort(jobs: Job[]): number {
  const legacy = jobs.length === 1 ? LEGACY_PORT[jobs[0]] : undefined;
  return Number(process.env.WORKER_PORT || legacy || process.env.PORT || 3001);
}

// Tests COMPLETED 10 min - 48 h ago that still have no analytics.
const ANALYTICS_SWEEP_INTERVAL_MS = 10 * 60_000;
// Step 8.3: queue depth / dead-letter check.
const QUEUE_ALERT_INTERVAL_MS = Number(process.env.QUEUE_ALERT_CHECK_SEC ?? 60) * 1000;
const ANALYTICS_SWEEP_MIN_AGE_MS = 10 * 60_000;
const ANALYTICS_SWEEP_WINDOW_MS = 48 * 3600_000;

const timers: NodeJS.Timeout[] = [];

/** Runs `fn` every `ms`, never two at once; errors are logged. */
function every(ms: number, label: string, fn: () => Promise<void>) {
  let running = false;
  timers.push(
    setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await track(fn()); // shutdown waits for a sweep that has started
      } catch (err: any) {
        console.error(`${label} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }, ms),
  );
}

async function startJob(job: Job) {
  switch (job) {
    case "eval": {
      const { UpdateFinalEvaluationConsumer } = await import("../rabbitmq/consumers/testEvalution-consumer");
      await new UpdateFinalEvaluationConsumer(rabbitMQClient).start();
      return;
    }
    case "autosave": {
      const { UpdateTestDetailsConsumer } = await import("../rabbitmq/consumers/updateTestDetails-consumer");
      const { sweepDueAutosaves } = await import("../services/autosaveFlushService");
      const { autosaveDbIntervalMs } = await import("../services/autosaveStore");
      await new UpdateTestDetailsConsumer(rabbitMQClient).start();
      // Write-behind (step 3.2): write tests that stopped autosaving.
      if (autosaveDbIntervalMs() > 0) {
        every(60_000, "Autosave sweep", async () => metrics.inc("autosave.sweep.flushed", await sweepDueAutosaves()));
        console.info(`Autosave write-behind on: DB every ${autosaveDbIntervalMs() / 1000}s per test.`);
      }
      return;
    }
    case "practice": {
      const { SubmitChapterAttemptConsumer } = await import("../rabbitmq/consumers/submitChapterAttempt-consumer");
      const { sweepDuePractice } = await import("../services/practiceFlushService");
      const { practiceDbIntervalMs } = await import("../services/chapterWiseCacheService");
      await new SubmitChapterAttemptConsumer(rabbitMQClient).start();
      // Practice write-behind (step 3.4). Runs even when the interval is 0,
      // so attempts left waiting after switching it off are still written.
      every(60_000, "Practice sweep", async () => metrics.inc("practice.sweep.attempts", await sweepDuePractice()));
      if (practiceDbIntervalMs() > 0) {
        console.info(`Practice write-behind on: DB within ${practiceDbIntervalMs() / 1000}s of a student's first waiting attempt.`);
      }
      return;
    }
    case "email": {
      const { EmailConsumer } = await import("../rabbitmq/consumers/email-consumer");
      const { emailService } = await import("../services/brevoService");
      const { broadcastService } = await import("../services/broadcastService");
      await new EmailConsumer(rabbitMQClient, emailService).start();
      // Announcement emails (step 3.6): a few per minute, under a daily cap.
      every(60_000, "Broadcast email round", async () =>
        metrics.inc("broadcast.emails.sent", await broadcastService.sendDueEmails(emailService)),
      );
      return;
    }
    case "emailAdd": {
      const { EmailAddingConsumer } = await import("../rabbitmq/consumers/emailAdding-consumer");
      await new EmailAddingConsumer(rabbitMQClient).start();
      return;
    }
    case "watchdog": {
      const { StreakConsumer } = await import("../rabbitmq/consumers/streak-consumer");
      const { testStatus } = await import("../repositories/testStatus.db");
      await new StreakConsumer(rabbitMQClient).start();
      // Step 1.5: submit saves the test, then publishes the analytics job.
      // If that publish failed, re-queue it here (repeats are harmless).
      every(ANALYTICS_SWEEP_INTERVAL_MS, "Watchdog analytics sweep", async () => {
        const stuck = await testStatus.findUnanalyzedCompleted(ANALYTICS_SWEEP_MIN_AGE_MS, ANALYTICS_SWEEP_WINDOW_MS, 50);
        for (const t of stuck) {
          await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.testEvaluation, { testId: t.id, studentId: t.studentId });
        }
        metrics.inc("watchdog.analyticsRequeued", stuck.length);
        if (stuck.length) console.info(`Watchdog: re-queued analytics for ${stuck.length} tests.`);
      });
      // Step 8.3: dead letters, backlog, or no consumer → alert.
      const alertState = newAlertState();
      every(QUEUE_ALERT_INTERVAL_MS, "Queue alert check", async () => {
        const stats = await rabbitMQClient.queueStats();
        if ("error" in stats) return; // reconnecting: the health check covers it
        for (const a of evaluateQueues(stats as any, Date.now(), alertState)) reportAlert(a.key, a.message, { queues: stats });
      });
      return;
    }
  }
}

// Jobs that read or write Redis (REDIS_HOST) and must wait for it.
const NEEDS_REDIS: Job[] = ["eval", "autosave", "practice"];

export async function startWorker(jobs: Job[]) {
  initErrorTracking("worker"); // step 8.3; no-op without SENTRY_DSN
  console.info(`Starting worker: ${jobs.join(", ")}`);
  startMetricsLogger(`worker:${jobs.join("+")}`);

  rabbitMQClient.setExitOnFailure(true);
  await rabbitMQClient.connect();

  if (jobs.some((j) => NEEDS_REDIS.includes(j))) {
    // Throws after 5 failed checks; main() exits so the platform restarts us.
    await waitForRedis({ maxAttempts: 5 });
  }
  if (jobs.includes("practice")) {
    // markAttempted() needs the question -> bit index map.
    const { questionBitmapRegistry } = await import("../services/uniqueCountService");
    await questionBitmapRegistry.load();
  }

  for (const job of jobs) await startJob(job);
  console.info(`Worker is now listening (${jobs.join(", ")})`);

  const app = express();
  app.get(METRICS_PATH, metricsHandler);
  app.get("/health", (_req: any, res: any) => {
    if (!rabbitMQClient.isConnected()) return res.status(503).send("Worker: RabbitMQ disconnected");
    return res.status(200).send(`Worker is running (${jobs.join(", ")})`);
  });
  const port = healthPort(jobs);
  const server = app.listen(port, () => console.info(`Health check server listening on port ${port}`));

  // Graceful shutdown (step 6.2): stop taking work, let started work
  // finish (up to SHUTDOWN_GRACE_SEC), then close connections.
  installShutdown("worker", [
    ["stop timers", () => timers.forEach(clearInterval)],
    ["stop consumers", () => stopConsumers()],
    ["wait for jobs in progress", async (deadline) => {
      const n = inFlightCount();
      if (n) console.info(`Waiting for ${n} job(s) in progress...`);
      if (!(await waitForIdle(deadline - Date.now()))) {
        console.warn(`${inFlightCount()} job(s) still running at the deadline; their messages go back to the queue.`);
      }
    }],
    ["close health server", (deadline) => closeHttpServer(server, Math.min(deadline, Date.now() + 2_000))],
    ["send error reports", () => flushErrorTracking()],
    ...closeSharedClients(),
  ]);
}

if (require.main === module) {
  (async () => {
    try {
      await startWorker(parseJobs(process.env.WORKERS));
    } catch (error: any) {
      console.error("Worker failed to start:", error?.message ?? error);
      process.exit(1);
    }
  })();
}
