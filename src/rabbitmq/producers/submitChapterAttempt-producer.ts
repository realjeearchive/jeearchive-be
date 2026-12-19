import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class SubmitChapterAttemptProducer {
  async submitAttemptData(data: any) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.submitChapterAttempt, data);
      console.log("Chapter attempt final submit queued");
    } catch (err: any) {
      console.error("Chapter attempt submit producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const submitChapterAttemptProducer = new SubmitChapterAttemptProducer();
