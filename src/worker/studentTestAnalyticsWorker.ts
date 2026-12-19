import express from "express"; 
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";

import { STUDENT_TEST_ANALYTICS_WORKER_PORT, REDIS_HOST, REDIS_PORT, REDIS_USERNAME, REDIS_PASSWORD } from "../config/env";
import { StudentTestAnanlyticsConsumer } from "../rabbitmq/consumers/studentTestAnalytics-consumer";
import { ensureRedisRings } from "../lib/redisBootstrap";

const studentTestAnalyticsWorker = async () => {
    try {
        console.log("Starting Student Test Analytics Worker Service...");

        rabbitMQClient.setExitOnFailure(true);
        await rabbitMQClient.connect();

        // Throws after 5 failed attempts; the catch below exits so the platform restarts us.
        await ensureRedisRings(["auth", "dashboard"], { maxAttempts: 5 });

        // 2. Start the Consumer
        const studentTestAnalytics = new StudentTestAnanlyticsConsumer(rabbitMQClient);
        await studentTestAnalytics.start();
        
        console.log("Student Test Analytics  Worker is now listening for messages...");

      
        const app = express();

      
        app.get(METRICS_PATH, metricsHandler);
     
        const port = STUDENT_TEST_ANALYTICS_WORKER_PORT || 3006; 

     
        app.get("/health", (req: any , res:any) => {
            if (!rabbitMQClient.isConnected()) {
                return res.status(503).send("Student Test Analytics Worker RabbitMQ disconnected");
            }
            return res.status(200).send("Student Test Analytics Worker is Running");
        });

        app.listen(port, () => {
            console.log(`Health check server listening on port ${port}`);
        });
        

        
        process.on("SIGTERM", async () => {
            console.log("SIGTERM received. Closing...");
            process.exit(0);
        });

    } catch (error) {
        console.error("Student Test Analytics  Worker failed to start:", error);
        process.exit(1);
    }
};

startMetricsLogger("worker:studentTestAnalyticsWorker");
studentTestAnalyticsWorker() ;