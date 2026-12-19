import "../lib/logSetup"; // must stay first (step 4.6)
import express from "express"; 
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { EmailAddingConsumer } from "../rabbitmq/consumers/emailAdding-consumer";
import { EMAIL_ADDING_WORKER_PORT } from "../config/env";

const startEmailAddingWorker = async () => {
    try {
        console.info("Starting Email Adding Worker Service...");

        rabbitMQClient.setExitOnFailure(true);
        await rabbitMQClient.connect();

        // 2. Start the Consumer
        const emailAddingConsumer = new EmailAddingConsumer(rabbitMQClient) ; 
        await emailAddingConsumer.start() ; 
        
        console.info("Email Adding Worker is now listening for messages...");

      
        const app = express();

      
        app.get(METRICS_PATH, metricsHandler);
     
        const port = EMAIL_ADDING_WORKER_PORT || 3001; 

     
        app.get("/health", (req: any , res:any) => {
            if (!rabbitMQClient.isConnected()) {
                return res.status(503).send("Email Adding Worker RabbitMQ disconnected");
            }
            return res.status(200).send("Email Adding Worker is Running");
        });

        app.listen(port, () => {
            console.info(`Health check server listening on port ${port}`);
        });
        

        
        process.on("SIGTERM", async () => {
            console.info("SIGTERM received. Closing...");
            process.exit(0);
        });

    } catch (error) {
        console.error("Email Adding Worker failed to start:", error);
        process.exit(1);
    }
};

startMetricsLogger("worker:emailAddingWorker");
startEmailAddingWorker();