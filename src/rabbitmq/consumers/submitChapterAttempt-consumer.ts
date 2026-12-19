import { chapterWisePractice } from "../../repositories/chapterWisePractice.db";
import { analytics } from "../../repositories/analytics.db";
import { chapterWiseCacheService } from "../../services/chapterWiseCacheService";
import { MqClient, startConsumer } from "../consumerRunner";

export class SubmitChapterAttemptConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<any>(this.connection, {
      name: "SubmitChapterAttemptConsumer",
      queue: "submitChapterAttempt_queue",
      handler: async (data, ctx) => {
        console.log(`Processing Chapter Attempt Final Submit for User: ${data.studentId}`);

        // Each step runs once even if a later step fails and the message is
        // retried: persistPracticeAnalytics increments counters, so running
        // it twice would double-count the attempt.
        await ctx.step("attempt", () =>
          chapterWisePractice.saveQuestionAttempt({
            studentId: data.studentId,
            questionId: data.questionId,
            status: data.status,
            timeSpent: data.timeSpent,
            userAnswer: data.userAnswer,
            isCorrect: data.isCorrect,
            marksObtained: data.marksObtained,
            isFinalSubmit: true,
          }),
        );

        if (data.subjectId && data.type) {
          await ctx.step("analytics", () =>
            analytics.persistPracticeAnalytics(
              data.studentId,
              data.subjectId,
              {
                questionId: data.questionId,
                verdict: data.verdict ?? (data.isCorrect ? "correct" : "wrong"),
                marks: data.marksObtained ?? 0,
                positiveMarks: data.positiveMarks ?? 0,
                type: data.type,
                timeSpent: data.timeSpent ?? 0,
                userAnswer: data.userAnswer ?? [],
                isVisited: true,
                chapterId: data.chapterId ?? null,
                examName: data.examName ?? null,
              },
              { persistAttemptRecord: false },
            ),
          );
        }

        // DB confirmed — now safe to delete from Redis
        await chapterWiseCacheService.deleteAttemptData(data.studentId, data.questionId);
        console.log("Chapter Submit Processed Successfully");
      },
    });
  }
}
