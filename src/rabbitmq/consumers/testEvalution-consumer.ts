import { testStatus } from "../../repositories/testStatus.db";
import { testSyncService } from "../../services/testSyncService";
import { MqClient, startConsumer } from "../consumerRunner";

export class UpdateFinalEvaluationConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "TestEvaluationConsumer",
      queue: "testEvalution_queue",
      // Both steps are safe to repeat: finalSubmitTest writes the same final
      // answers again, and syncAfterSubmission skips tests already analyzed
      // (its analytics write and the isAnalyzed flag are one transaction).
      handler: async (data) => {
        console.log(`Processing Test Evaluation for student: ${data.studentId}`);

        // Step 1: Save all question verdicts to DB, mark test COMPLETED
        await testStatus.finalSubmitTest(data.testId, data.studentId, data.created_at, data.report);

        // Step 2: Build SummaryReport from saved DB data → persist analytics → clean up Redis
        await testSyncService.syncAfterSubmission(data.testId, data.studentId);

        console.log(`Test ${data.testId} fully evaluated and synced`);
      },
    });
  }
}
