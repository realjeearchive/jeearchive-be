import "../lib/logSetup"; // must stay first (step 4.6)
import express from "express"; 
import { metricsHandler, METRICS_PATH, startMetricsLogger } from "../lib/metrics";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { EmailConsumer } from "../rabbitmq/consumers/email-consumer";
import { EMAIL_WORKER_PORT } from "../config/env";
import { emailService } from "../services/brevoService";
import { broadcastService } from "../services/broadcastService";
import { metrics } from "../lib/metrics";

const startEmailWorker = async () => {
    try {
        console.info("Starting Email Worker Service...");

        rabbitMQClient.setExitOnFailure(true);
        await rabbitMQClient.connect();

        // 2. Start the Consumer
        const emailConsumer = new EmailConsumer(rabbitMQClient , emailService);
        await emailConsumer.start();
        
        console.info("Email Worker is now listening for messages...");

        // Announcement emails (step 3.6): a few per minute, under a daily cap.
        let sending = false;
        setInterval(async () => {
            if (sending) return;
            sending = true;
            try {
                metrics.inc("broadcast.emails.sent", await broadcastService.sendDueEmails(emailService));
            } catch (err: any) {
                console.error("Broadcast email round failed:", err?.message ?? err);
            } finally {
                sending = false;
            }
        }, 60_000);

      
        const app = express();

      
        app.get(METRICS_PATH, metricsHandler);
     
        const port = EMAIL_WORKER_PORT || 3001; 

     
        app.get("/health", (req: any , res:any) => {
            if (!rabbitMQClient.isConnected()) {
                return res.status(503).send("Email Worker RabbitMQ disconnected");
            }
            return res.status(200).send("Email Worker is Running");
        });

        app.listen(port, () => {
            console.info(`Health check server listening on port ${port}`);
        });
        

        
        process.on("SIGTERM", async () => {
            console.info("SIGTERM received. Closing...");
            process.exit(0);
        });

    } catch (error) {
        console.error("Email Worker failed to start:", error);
        process.exit(1);
    }
};

startMetricsLogger("worker:emailWorker");
startEmailWorker();