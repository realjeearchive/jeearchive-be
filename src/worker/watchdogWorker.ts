import "../lib/logSetup"; // must stay first (step 4.6)
import express from "express";
import { metrics, metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { testStatus } from "../repositories/testStatus.db";
import { WATCHDOG_PORT } from "../config/env";

// The watchdog no longer pauses tests (step 3.1): it set every active test
// to PAUSED about every 2 minutes (~90 useless UPDATEs per test). "Paused"
// is now worked out when reading (displayStatus in testStatus.db.ts).

import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../rabbitmq/topology";

// Tests COMPLETED 10 min - 48 h ago that still have no analytics.
const ANALYTICS_SWEEP_INTERVAL_MS = 10 * 60_000;
const ANALYTICS_SWEEP_MIN_AGE_MS = 10 * 60_000;
const ANALYTICS_SWEEP_WINDOW_MS = 48 * 3600_000;
import { StreakConsumer } from "../rabbitmq/consumers/streak-consumer";

const startWatchdogWorker = async () => {
    try {
        rabbitMQClient.setExitOnFailure(true);
        await rabbitMQClient.connect();
        const streakConsumer = new StreakConsumer(rabbitMQClient);
        await streakConsumer.start();
        
        // Step 1.5: submit saves the test, then publishes the analytics job.
        // If that publish failed, re-queue it here (repeats are harmless).
        const analyticsSweepId = setInterval(async () => {
            try {
                const stuck = await testStatus.findUnanalyzedCompleted(
                    ANALYTICS_SWEEP_MIN_AGE_MS, ANALYTICS_SWEEP_WINDOW_MS, 50,
                );
                for (const t of stuck) {
                    await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.testEvaluation, {
                        testId: t.id,
                        studentId: t.studentId,
                    });
                }
                metrics.inc("watchdog.analyticsRequeued", stuck.length);
                if (stuck.length) console.info(`Watchdog: re-queued analytics for ${stuck.length} tests.`);
            } catch (err) {
                console.error("Watchdog analytics sweep failed:", err);
            }
        }, ANALYTICS_SWEEP_INTERVAL_MS);

        

      
        const app = express();

        

      
        app.get(METRICS_PATH, metricsHandler);
        const port = WATCHDOG_PORT || 3003;

        app.get("/health", (req: any , res:any) => {
            if (!rabbitMQClient.isConnected()) {
                return res.status(503).send("Watchdog RabbitMQ disconnected");
            }
            return res.status(200).send("Watchdog is guarding");
        });

        app.listen(port, () => {
            console.info(`Watchdog Health check listening on port ${port}`);
        });

     
        process.on("SIGTERM", () => {
            console.info("SIGTERM received. Stopping Watchdog...");
            clearInterval(analyticsSweepId);
            process.exit(0);
        });

    } catch (error) {
        console.error("Watchdog failed to start:", error);
        process.exit(1);
    }
};

startMetricsLogger("worker:watchdogWorker");
startWatchdogWorker();