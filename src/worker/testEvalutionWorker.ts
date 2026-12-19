import express from "express"; 
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";

import {  EVALUATION_WORKER_PORT } from "../config/env";
import { UpdateFinalEvaluationConsumer } from "../rabbitmq/consumers/testEvalution-consumer";
import redisManager from "../lib/redisManager";
import { REDIS_HOST, REDIS_PORT, REDIS_USERNAME, REDIS_PASSWORD } from "../config/env";

const testEvaluationWorker = async () => {
    try {
        console.log("Starting Test Evalution Worker Service...");

        rabbitMQClient.setExitOnFailure(true);
        await rabbitMQClient.connect();

        // 2. Initialize Redis Rings
        if (REDIS_HOST) {
            await redisManager.addDashboardInstances([
                { type: 2, url: REDIS_HOST as string, email: '' } as any
            ]);
            await redisManager.addAuthInstances([
                { type: 2, url: REDIS_HOST as string, email: '' } as any
            ]);
        }

        // 3. Start the Consumer
        const updateFinalEvaluation = new UpdateFinalEvaluationConsumer(rabbitMQClient);
        await updateFinalEvaluation.start();
        
        console.log("Evalution Worker is now listening for messages...");

      
        const app = express();

      
        app.get(METRICS_PATH, metricsHandler);
     
        const port = EVALUATION_WORKER_PORT || 3006; 

     
        app.get("/health", (req: any , res:any) => {
            if (!rabbitMQClient.isConnected()) {
                return res.status(503).send("Evaluation Worker RabbitMQ disconnected");
            }
            return res.status(200).send("Evaluation Worker is Running");
        });

        app.listen(port, () => {
            console.log(`Health check server listening on port ${port}`);
        });
        

        
        process.on("SIGTERM", async () => {
            console.log("SIGTERM received. Closing...");
            process.exit(0);
        });

    } catch (error) {
        console.error("Evaluation Worker failed to start:", error);
        process.exit(1);
    }
};

startMetricsLogger("worker:testEvalutionWorker");
testEvaluationWorker() ;