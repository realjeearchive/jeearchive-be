import { analytics } from "../../repositories/analytics.db";
import { MqClient, startConsumer } from "../consumerRunner";
import { ROUTING_KEYS } from "../topology";

export class StreakConsumer {
  constructor(private readonly rabbitMQ: MqClient) {}

  async start() {
    await startConsumer<any>(this.rabbitMQ, {
      name: "StreakConsumer",
      queue: "streak_update_queue",
      // Both writes set absolute values, so a retry is harmless.
      handler: async (data, ctx) => {
        if (!data.studentId) return;
        if (ctx.routingKey === ROUTING_KEYS.streakReset) {
          await analytics.resetStreak(data.studentId);
        } else {
          await analytics.updateStreak(data.studentId, data.currentStreak, data.maxStreak);
        }
      },
    });
  }
}
