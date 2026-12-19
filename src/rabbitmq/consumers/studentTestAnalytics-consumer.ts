import { analytics } from "../../repositories/analytics.db";
import { cacheService } from "../../lib/caching";
import { cachingDataTestUpperLayer } from "../../types/caching.types";
import { MqClient, startConsumer } from "../consumerRunner";

// Note: nothing publishes to this queue today (plan step 3.5).
export class StudentTestAnanlyticsConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "StudentTestAnalyticsConsumer",
      queue: "studentTestAnalytics_queue",
      handler: async (data, ctx) => {
        console.log(`Processing Student Test Analytics Update for User: ${data.studentId}`);

        await ctx.step("persist", () =>
          analytics.persistTestAnalytics(data.testId, data.studentId, data.report),
        );

        await cacheService.deleteCache(`${data.studentId}:${data.testId}:${data.created_at}`);

        const upperLayer: cachingDataTestUpperLayer = await cacheService.getCache(
          `${data.studentId}:testUpperLayer`,
        );
        if (upperLayer?.testId?.length) {
          upperLayer.testId = upperLayer.testId.filter((entry: any) => entry.id !== data.testId);
          await cacheService.setCache(`${data.studentId}:testUpperLayer`, upperLayer);
        }
        console.log("Student test analytics processed");
      },
    });
  }
}
