import { chapterWisePractice } from "../../repositories/chapterWisePractice.db";
import { chapterWiseCacheService } from "../../services/chapterWiseCacheService";
import { MqClient, startConsumer } from "../consumerRunner";

// Note: the frontend never calls the route that publishes here (plan step 3.5).
export class UpdateChapterAttemptConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "UpdateChapterAttemptConsumer",
      queue: "updateChapterAttempt_queue",
      handler: async (data, ctx) => {
        console.log(`Processing Chapter Attempt Update for User: ${data.studentId}`);

        await ctx.step("attempt", () =>
          chapterWisePractice.saveQuestionAttempt({
            studentId: data.studentId,
            questionId: data.questionId,
            status: data.status,
            timeSpent: data.timeSpent,
            userAnswer: data.userAnswer,
            isCorrect: false, // Update doesn't evaluate
            marksObtained: 0,
            isFinalSubmit: false,
          }),
        );

        await chapterWiseCacheService.deleteAttemptData(data.studentId, data.questionId);
        console.log("Chapter Update Processed Successfully");
      },
    });
  }
}
