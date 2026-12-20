import {
  PrismaClient,
  SubjectName,
  ExamName,
  AttemptStatus,
} from "@prisma/client";
import { database } from "../lib/database";
import { questionBitmapRegistry } from "../services/uniqueCountService";
import { question } from "./question.db";
import { chapter } from "./chapter.db";

class ChapterWisePractice {
  private db: PrismaClient;

  constructor(database: PrismaClient) {
    this.db = database;
  }

  public async getAllPracticeAttemptsRaw(studentId: string) {
    return this.db.chapterWiseQuestionAttemptStatus.findMany({
      where: { studentId },
      include: {
        question: {
          select: {
            type: true,
            subjects: { select: { name: true } },
          },
        },
      },
    });
  }
  public async getChapterQuestionsWithStats(
    chapterId: string,
    studentId: string,
  ) {
    const { redisConfig, questionRedisclient, REDIS_CACHE_EXPIRATION } = await import("../lib/redis");

    const redisKey = redisConfig.getRedisQuestionsUsingChapterId(chapterId);
    let questionList: any[] = [];
    const cachedQuestions = await questionRedisclient.get(redisKey);

    if (cachedQuestions) {
      console.log(`[Cache Hit] Questions for chapter "${chapterId}" coming from Redis.`);
      questionList = JSON.parse(cachedQuestions);
    } else {
      console.log(`[Cache Miss] Questions for chapter "${chapterId}" coming from Database.`);
      questionList = await question.getQuestionsWithSignedUrls(chapterId);
      await questionRedisclient.setEx(redisKey, REDIS_CACHE_EXPIRATION, JSON.stringify(questionList));
    }

    const bookmarkedSet = await question.getBookmarkedQuestionIds(studentId, chapterId);

    questionList.sort((a: any, b: any) => {
      const yearA = a.papers?.year ?? 0;
      const yearB = b.papers?.year ?? 0;
      return yearB - yearA;
    });

   

    const { questionIds: attemptedIdsList } =
      await questionBitmapRegistry.getAttemptedQuestionIds(studentId);
    const attemptedSet = new Set(attemptedIdsList);

    let totalMainQuestions = 0;
    let totalAdvancedQuestions = 0;
    let uniqueSolvedMain = 0;
    let uniqueSolvedAdvanced = 0;

    const mappedQuestions = questionList.map((q: any) => {
      const isMains = q.exam === ExamName.JEE_MAIN;
      
      if (isMains) totalMainQuestions++;
      else totalAdvancedQuestions++;

      const isAttemptedSuccessfully = attemptedSet.has(q.id);
      const isBookmarked = bookmarkedSet.has(q.id);

      if (isAttemptedSuccessfully) {
        if (isMains) uniqueSolvedMain++;
        else uniqueSolvedAdvanced++;
      }

      const { ...cleanQuestion } = q;

      return {
        ...cleanQuestion,
        isBookmarked,
        attemptStatus: isAttemptedSuccessfully
          ? "Successfully attempted"
          : "Not successfully done",
      };
    });

    const chapterData = await chapter.gettingChapterDetails(chapterId); 

    return {
      stats: {
        totalQuestions: questionList.length,
        totalMainQuestions,
        totalAdvancedQuestions,
        uniqueSolvedMainQuestions: uniqueSolvedMain,
        uniqueSolvedAdvancedQuestions: uniqueSolvedAdvanced,
        totalUniqueSolved: uniqueSolvedMain + uniqueSolvedAdvanced,
      },
      chapterData,
      jeeMain: mappedQuestions.filter((q: any) => q.exam === ExamName.JEE_MAIN),
      jeeAdvanced: mappedQuestions.filter((q: any) => q.exam === ExamName.JEE_ADVANCED),
    };
  }

  
  // API #5: Get attempt history for a specific question
  public async getQuestionAttemptsHistory(
    questionId: string,
    studentId: string,
  ) {
    const { chapterWiseCacheService } = await import("../services/chapterWiseCacheService");

    // ── 1. Fetch Redis pending attempts (NOW AN ARRAY) ─────────────────────────
    const activeRedisAttempts = await chapterWiseCacheService.getAttemptData(
      studentId,
      questionId,
    );

    // ── 2. Fetch ALL DB chapter attempts ───────────────────────────────────────
    const chapterAttemptsRaw = await this.db.chapterWiseQuestionAttemptStatus.findMany({
      where: { questionId, studentId },
      orderBy: { created_at: "desc" },
    });

    const chapterAttempts = chapterAttemptsRaw.map(attempt => ({
      ...attempt,
      isPending: false 
    }));

    // ── 3. Merge Redis Array into History ──────────────────────────────────────
    // Redis is read before the DB: if the worker wrote an attempt in between
    // (usual right after a submit), it is in both. DB rows use the attempt's
    // id, so drop the Redis copy of anything already in the DB.
    const inDb = new Set(chapterAttemptsRaw.map((a) => a.id));
    const pendingRedisAttempts = activeRedisAttempts
      .filter((redisAttempt: any) => !redisAttempt.attemptId || !inDb.has(redisAttempt.attemptId))
      .map((redisAttempt, index) => ({
      id: `pending-${questionId}-${redisAttempt.timestamp || Date.now()}-${index}`,
      questionId,
      studentId,
      questionStatus: redisAttempt.status as AttemptStatus,
      isCorrect: redisAttempt.isCorrect ?? false,
      marksObtained: redisAttempt.marksObtained ?? 0,
      timeSpent: redisAttempt.timeSpent,
      userAnswer: redisAttempt.userAnswer,
      created_at: new Date(redisAttempt.timestamp || Date.now()),
      isAnalyzed: false,
      isPending: true,
    }));

    // Sort pending attempts so the newest is at the top
    pendingRedisAttempts.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    // Combine them (Redis attempts on top, DB attempts below)
    const mergedChapterAttempts = [...pendingRedisAttempts, ...chapterAttempts];

    // ── 4. Fetch DB test attempts ──────────────────────────────────────────────
    const dbTestAttemptsRaw = await this.db.testQuestionAttemptStatus.findMany({
      where: { questionId, studentId },
      include: {
        testStatus: {
          include: {
            papers: { select: { exam: true, year: true, date: true } },
          },
        },
      },
      orderBy: { updated_at: "desc" },
    });

    const dbTestAttempts = dbTestAttemptsRaw.map(attempt => ({
      ...attempt,
      // The frontend sorts and labels history by created_at; test attempt
      // rows only have updated_at (written at submit). Without this it
      // showed "Invalid Date".
      created_at: attempt.updated_at,
      isPending: false
    }));

    // Submit writes the attempts to the DB before it returns (step 1.5), so
    // there are no "pending" test attempts in Redis to merge any more.
    const mergedTestAttempts = dbTestAttempts;

    return {
      chapterAttempts: mergedChapterAttempts,
      testAttempts: mergedTestAttempts,
    };
  }


    public async getChapterInfo(chapterId: string, studentId: string) {
    return await this.getChapterQuestionsWithStats(chapterId, studentId);
  }

}

export const chapterWisePractice = new ChapterWisePractice(database);