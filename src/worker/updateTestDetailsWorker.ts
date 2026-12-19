import "../lib/logSetup"; // must stay first (step 4.6)
import express from "express";
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { UpdateTestDetailsConsumer } from "../rabbitmq/consumers/updateTestDetails-consumer";
import { UPDATE_WORKER_PORT } from "../config/env"; 
import { ensureRedisRings } from "../lib/redisBootstrap";
import { metrics } from "../lib/metrics";
import { sweepDueAutosaves } from "../services/autosaveFlushService";
import { autosaveDbIntervalMs } from "../services/autosaveStore";

const startUpdateWorker = async () => {
    try {
        console.info("Starting Update Test Details Worker Service...");

        rabbitMQClient.setExitOnFailure(true);
        await rabbitMQClient.connect();

        // Throws after 5 failed attempts; the catch below exits so the platform restarts us.
        await ensureRedisRings(["auth", "dashboard"], { maxAttempts: 5 });

      
        const updateConsumer = new UpdateTestDetailsConsumer(rabbitMQClient);
        await updateConsumer.start();
        
        console.info("Update Worker is now listening for messages...");

        // Write-behind (step 3.2): write tests that stopped autosaving.
        let sweepId: NodeJS.Timeout | undefined;
        if (autosaveDbIntervalMs() > 0) {
            let running = false;
            sweepId = setInterval(async () => {
                if (running) return;
                running = true;
                try {
                    metrics.inc("autosave.sweep.flushed", await sweepDueAutosaves());
                } catch (err: any) {
                    console.error("Autosave sweep failed:", err?.message ?? err);
                } finally {
                    running = false;
                }
            }, 60_000);
            console.info(`Autosave write-behind on: DB every ${autosaveDbIntervalMs() / 1000}s per test.`);
        }

     
        const app = express();

     
        app.get(METRICS_PATH, metricsHandler);
        
    
        const port = UPDATE_WORKER_PORT || 3002; 

        app.get("/health", (req: any , res:any) => {
            if (!rabbitMQClient.isConnected()) {
                return res.status(503).send("Update Test Worker RabbitMQ disconnected");
            }
            return res.status(200).send("Update Test Worker is Running");
        });

        app.listen(port, () => {
            console.info(`Health check server listening on port ${port}`);
        });

  
        process.on("SIGTERM", async () => {
            console.info("SIGTERM received. Closing Update Worker...");
            if (sweepId) clearInterval(sweepId);
            process.exit(0);
        });

    } catch (error) {
        console.error("Update Worker failed to start:", error);
        process.exit(1);
    }
};

startMetricsLogger("worker:updateTestDetailsWorker");
startUpdateWorker();