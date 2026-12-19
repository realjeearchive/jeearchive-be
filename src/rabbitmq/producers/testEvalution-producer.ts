import { rabbitMQClient } from "../connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../topology";

// Resolves only after RabbitMQ confirms the message is stored (step 1.3).
export class TestEvaluationProducer {
  async evaluateTheData(data: any) {
    try {
      await rabbitMQClient.publish(MAIN_EXCHANGE, ROUTING_KEYS.testEvaluation, data);
      console.log("Test evaluation queued");
    } catch (err: any) {
      console.error("Test evaluation producer error:", err?.message ?? err);
      throw err;
    }
  }
}

export const testEvaluationProducer = new TestEvaluationProducer();
