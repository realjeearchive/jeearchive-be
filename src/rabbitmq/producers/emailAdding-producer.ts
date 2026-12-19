import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class EmailAddingProducer {
  async add(data: string) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.emailAdding, data);
      console.log("Email queued for adding to the database");
    } catch (err: any) {
      console.error("Email adding producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const emailAddingProducer = new EmailAddingProducer();
