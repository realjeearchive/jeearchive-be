import "../lib/logSetup"; // must stay first (step 4.6)
import express from "express";
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { SubmitChapterAttemptConsumer } from "../rabbitmq/consumers/submitChapterAttempt-consumer";
import { ensureRedisRings } from "../lib/redisBootstrap";
import { REDIS_HOST, REDIS_PORT, REDIS_USERNAME, REDIS_PASSWORD,   SUBMIT_CHAPTER_WISE_PORT } from "../config/env";
import { questionBitmapRegistry } from "../services/uniqueCountService";
import { metrics } from "../lib/metrics";
import { sweepDuePractice } from "../services/practiceFlushService";
import { practiceDbIntervalMs } from "../services/chapterWiseCacheService";

const startSubmitChapterWorker = async () => {
  try {
    console.info("Starting Submit Chapter Attempt Worker Service...");

    rabbitMQClient.setExitOnFailure(true);
    await rabbitMQClient.connect();

    // Initialise the Dashboard Redis ring so cacheService works in this worker process
    // Throws after 5 failed attempts; the catch below exits so the platform restarts us.
    await ensureRedisRings(["dashboard"], { maxAttempts: 5 });

    // Load the bitmap registry so questionBitmapRegistry.markAttempted() works
    await questionBitmapRegistry.load();

    const submitConsumer = new SubmitChapterAttemptConsumer(rabbitMQClient);
    await submitConsumer.start();

    console.info("Submit Chapter Worker is now listening for messages...");

    // Practice write-behind (step 3.4): write students whose attempts have
    // waited PRACTICE_DB_INTERVAL_SEC. Runs even when that is 0, so attempts
    // left waiting after switching it off are still written.
    let sweeping = false;
    setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      try {
        metrics.inc("practice.sweep.attempts", await sweepDuePractice());
      } catch (err: any) {
        console.error("Practice sweep failed:", err?.message ?? err);
      } finally {
        sweeping = false;
      }
    }, 60_000);
    if (practiceDbIntervalMs() > 0) {
      console.info(`Practice write-behind on: DB within ${practiceDbIntervalMs() / 1000}s of a student's first waiting attempt.`);
    }

    const app = express();

    app.get(METRICS_PATH, metricsHandler);
    const port = SUBMIT_CHAPTER_WISE_PORT || 3000; // Hardcoded fallback or use env

    app.get("/health", (req: any, res: any) => {
      if (!rabbitMQClient.isConnected()) {
        return res.status(503).send("Submit Chapter Worker RabbitMQ disconnected");
      }
      return res.status(200).send("Submit Chapter Worker is Running");
    });

    app.listen(port, () => {
      console.info(`Health check server listening on port ${port}`);
    });

    process.on("SIGTERM", async () => {
      console.info("SIGTERM received. Closing Submit Chapter Worker...");
      process.exit(0);
    });
  } catch (error) {
    console.error("Submit Chapter Worker failed to start:", error);
    process.exit(1);
  }
};

startMetricsLogger("worker:submitChapterAttemptWorker");
startSubmitChapterWorker();
