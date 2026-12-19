import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class UpdateChapterAttemptProducer {
  async updateAttemptData(data: any) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.updateChapterAttempt, data);
      console.log("Chapter attempt update queued");
    } catch (err: any) {
      console.error("Chapter attempt update producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const updateChapterAttemptProducer = new UpdateChapterAttemptProducer();
