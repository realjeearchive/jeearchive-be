import { testStatus } from "../../repositories/testStatus.db";
import { autosaveFlushService } from "../../services/autosaveFlushService";
import { metrics } from "../../lib/metrics";
import { MqClient, startConsumer } from "../consumerRunner";

export class UpdateTestDetailsConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "UpdateTestDetailsConsumer",
      queue: "updateTestDetails_queue",
      handler: async (data, ctx) => {
        // Normal path (step 1.4): write the latest cumulative state from Redis.
        // The Redis copy is kept until the test is submitted or expires.
        const result = await autosaveFlushService.flush(
          data.userId,
          data.testId,
          typeof data.seq === "number" ? data.seq : undefined,
        );
        metrics.inc(`autosave.flush.${result}`);
        if (result !== "fallback") return;

        // No usable Redis copy: apply this message's own changes. On a retry
        // (10 s+ later) newer autosaves may already be in the DB, so pass the
        // publish time and older answers won't overwrite them.
        await testStatus.updatingTestDetails(data, {
          staleBefore: ctx.attempt > 1 ? ctx.publishedAt : undefined,
        });
      },
    });
  }
}
