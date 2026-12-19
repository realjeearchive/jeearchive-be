import express from "express";
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { SubmitChapterAttemptConsumer } from "../rabbitmq/consumers/submitChapterAttempt-consumer";
import { ensureRedisRings } from "../lib/redisBootstrap";
import { REDIS_HOST, REDIS_PORT, REDIS_USERNAME, REDIS_PASSWORD,   SUBMIT_CHAPTER_WISE_PORT } from "../config/env";
import { questionBitmapRegistry } from "../services/uniqueCountService";

const startSubmitChapterWorker = async () => {
  try {
    console.log("Starting Submit Chapter Attempt Worker Service...");

    rabbitMQClient.setExitOnFailure(true);
    await rabbitMQClient.connect();

    // Initialise the Dashboard Redis ring so cacheService works in this worker process
    // Throws after 5 failed attempts; the catch below exits so the platform restarts us.
    await ensureRedisRings(["dashboard"], { maxAttempts: 5 });

    // Load the bitmap registry so questionBitmapRegistry.markAttempted() works
    await questionBitmapRegistry.load();

    const submitConsumer = new SubmitChapterAttemptConsumer(rabbitMQClient);
    await submitConsumer.start();

    console.log("Submit Chapter Worker is now listening for messages...");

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
      console.log(`Health check server listening on port ${port}`);
    });

    process.on("SIGTERM", async () => {
      console.log("SIGTERM received. Closing Submit Chapter Worker...");
      process.exit(0);
    });
  } catch (error) {
    console.error("Submit Chapter Worker failed to start:", error);
    process.exit(1);
  }
};

startMetricsLogger("worker:submitChapterAttemptWorker");
startSubmitChapterWorker();
