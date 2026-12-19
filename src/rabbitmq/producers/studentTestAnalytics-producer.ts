import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class StudentTestAnanlytics {
  async updateData(data: any) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.studentTestAnalytics, data);
      console.log("Student test analytics queued");
    } catch (err: any) {
      console.error("Student test analytics producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const studentTestAnalytics = new StudentTestAnanlytics();
