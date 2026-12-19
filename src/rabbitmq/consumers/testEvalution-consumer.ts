import { testStatus } from "../../repositories/testStatus.db";
import { testSyncService } from "../../services/testSyncService";
import { MqClient, startConsumer } from "../consumerRunner";

export class UpdateFinalEvaluationConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "TestEvaluationConsumer",
      queue: "testEvalution_queue",
      // Since step 1.5 the submit request saves the answers and COMPLETED
      // itself; this worker only builds the analytics. syncAfterSubmission
      // skips tests already analyzed, so repeats are safe.
      handler: async (data) => {
        console.log(`Processing Test Evaluation for student: ${data.studentId}`);

        // Messages queued before step 1.5 carry the report and expect the
        // worker to save the answers. finalSubmitTest repeats safely.
        if (data.report) {
          await testStatus.finalSubmitTest(data.testId, data.studentId, data.created_at, data.report);
        }

        await testSyncService.syncAfterSubmission(data.testId, data.studentId);
        console.log(`Test ${data.testId} analytics built`);
      },
    });
  }
}
