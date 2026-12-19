import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class UpdatingTestDetailsProducer {
  async updateData(data: any) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.updateTestDetails, data);
      console.log("Update test details queued");
    } catch (err: any) {
      console.error("Update test details producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const updatingTestDetailsProducer = new UpdatingTestDetailsProducer();
