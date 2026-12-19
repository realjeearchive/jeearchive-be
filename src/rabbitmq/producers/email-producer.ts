import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";
import { NotificationMessage } from "../../interfaces/notificationInterface";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class EmailProducer {
  async send(data: NotificationMessage) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.email, data);
      console.log("Email queued");
    } catch (err: any) {
      console.error("Email producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const emailProducer = new EmailProducer();
