import express from "express";
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { UpdateChapterAttemptConsumer } from "../rabbitmq/consumers/updateChapterAttempt-consumer";
import { ensureRedisRings } from "../lib/redisBootstrap";
import { REDIS_HOST, REDIS_PORT, REDIS_USERNAME, REDIS_PASSWORD } from "../config/env";

const startUpdateChapterWorker = async () => {
  try {
    console.log("Starting Update Chapter Attempt Worker Service...");

    rabbitMQClient.setExitOnFailure(true);
    await rabbitMQClient.connect();

    // Initialise the Dashboard Redis ring so cacheService works in this worker process
    // Throws after 5 failed attempts; the catch below exits so the platform restarts us.
    await ensureRedisRings(["dashboard"], { maxAttempts: 5 });

    const updateConsumer = new UpdateChapterAttemptConsumer(rabbitMQClient);
    await updateConsumer.start();

    console.log("Update Chapter Worker is now listening for messages...");

    const app = express();

    app.get(METRICS_PATH, metricsHandler);
    const port = 3008; // Hardcoded fallback or use env

    app.get("/health", (req: any, res: any) => {
      if (!rabbitMQClient.isConnected()) {
        return res.status(503).send("Update Chapter Worker RabbitMQ disconnected");
      }
      return res.status(200).send("Update Chapter Worker is Running");
    });

    app.listen(port, () => {
      console.log(`Health check server listening on port ${port}`);
    });

    process.on("SIGTERM", async () => {
      console.log("SIGTERM received. Closing Update Chapter Worker...");
      process.exit(0);
    });
  } catch (error) {
    console.error("Update Chapter Worker failed to start:", error);
    process.exit(1);
  }
};

startMetricsLogger("worker:updateChapterAttemptWorker");
startUpdateChapterWorker();
