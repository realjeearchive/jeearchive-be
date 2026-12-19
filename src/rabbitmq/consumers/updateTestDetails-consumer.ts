import { testStatus } from "../../repositories/testStatus.db";
import { dashboardCacheService } from "../../services/dashboardCacheService";
import { MqClient, startConsumer } from "../consumerRunner";

export class UpdateTestDetailsConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "UpdateTestDetailsConsumer",
      queue: "updateTestDetails_queue",
      handler: async (data, ctx) => {
        // On a retry (10 s+ later) newer autosaves may already be in the DB:
        // pass the publish time so older answers don't overwrite them.
        await testStatus.updatingTestDetails(data, {
          staleBefore: ctx.attempt > 1 ? ctx.publishedAt : undefined,
        });

        // ── DB confirmed — now safe to delete from Redis ───
        await dashboardCacheService.deleteTestUpdateData(data.userId, data.testId);
      },
    });
  }
}
