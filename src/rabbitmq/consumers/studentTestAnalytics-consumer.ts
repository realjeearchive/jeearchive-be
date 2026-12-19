import { analytics } from "../../repositories/analytics.db";
import { submittedReportCache } from "../../services/submittedReportCache";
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

        await submittedReportCache.delete(data.studentId, data.testId);
        console.log("Student test analytics processed");
      },
    });
  }
}
