import { Prisma, PrismaClient, ExamName, SubjectName, questionType } from "@prisma/client";
import { randomUUID } from "crypto";
import { database } from "../lib/database";
import {
  SubjectStats,
  QuestionTypeStat,
  ChapterStat,
  OverallStats,
  SummaryReport,
} from "../types/analytics.types";


class Analytics {
  private db: PrismaClient;

  constructor(database: PrismaClient) {
    this.db = database;
  }

 
  async collectingTotalQuestion() {
    return this.db.subjects.findMany();
  }

  async subjectAnanlytics(studentId: string) {
    return this.db.subjectAnalytics.findMany({ where: { studentId } });
  }

  async studentOverAllAnalytics(studentId: string) {
    return this.db.studentOverallAnalytics.findUnique({ where: { studentId } });
  }

  async questionWiseAnalytics(studentId: string) {
    return this.db.studentQuestionAnalytics.findMany({ where: { studentId } });
  }

  async chapterWiseAnalytics(studentId: string) {
    return this.db.chapterAnalytics.findMany({ where: { studentId } });
  }

  async examWiseAnalytics(studentId: string) {
    return this.db.examAnalytics.findMany({ where: { studentId } });
  }

 
  async testWiseData(studentId: string) {
    const [rows, chapterSnapshots] = await Promise.all([
      this.db.testAttemptSummary.findMany({
        where:   { studentId },
        include: {
          subjectResults:      true,
          questionTypeResults: true,
          testStatus: {
            include: {
              papers: {
                include: { exam: true },
              },
            },
          },
        },
        orderBy: { created_at: "desc" },
      }),
      this.db.testChapterAnalytics.findMany({
        where: { studentId },
      }),
    ]);

    const chaptersByTest: Record<string, any[]> = {};
    for (const snap of chapterSnapshots) {
      if (!chaptersByTest[snap.testStatusId]) {
        chaptersByTest[snap.testStatusId] = [];
      }
      chaptersByTest[snap.testStatusId].push({
        chapterId:      snap.chapterId,
        chapterName:    snap.chapterName,
        subjectName:    snap.subjectName,
        totalQuestions: snap.totalQuestions,
        attempt:        snap.attempt,
        correct:        snap.correct,
        partial:        snap.partial,
        wrong:          snap.wrong,
        positiveMarks:  snap.positiveMarks,
        maxMarks:       snap.maxPossible,
        partialMarks:   snap.partialMarks,
        negativeMarks:  snap.negativeMarks,
        marks:          snap.marksEarned,
        timeTaken:      snap.timeTaken,
        accuracy:       snap.accuracy,
      });
    }

    return rows.map((test) => {
      const paper = test.testStatus.papers;

      // ── Subject blocks (null-safe) ─────────────────────────────────────────
      const findSub = (name: SubjectName) =>
        test.subjectResults.find((s) => s.subjectName === name) ?? null;

      const buildSubject = (raw: ReturnType<typeof findSub>) => {
        if (!raw) return null;
        return {
          marks:          raw.marks,
          maxMarks:       raw.maxMarks,   
          correct:        raw.correct,
          wrong:          raw.wrong,
          partial:        raw.partial,
          attempt:        raw.attempted,
          timeTaken:      raw.timeTaken,
          totalQuestions: raw.totalQuestions,
          accuracy:       raw.accuracy,
        };
      };

   
      const questionTypes: Record<string, any> = {};
      for (const qt of test.questionTypeResults) {
        questionTypes[qt.questionType] = {
          marks:          qt.marks,
          maxMarks:       qt.maxMarks,   
          correct:        qt.correct,
          wrong:          qt.wrong,
          partial:        qt.partial,
          attempt:        qt.attempted,
          timeTaken:      qt.timeTaken,
          totalQuestions: qt.totalQuestions,
          accuracy:       qt.accuracy,
        };
      }

    
      const overAllAnalytics = {
        totalScore:     test.totalScore,   // marks
        maxScore:       test.maxScore,     // maxMarks
        timeTaken:      test.timeTaken,
        totalQuestions: paper?.totalQuestions ?? 0,
        accuracy:       test.accuracy,
        percentage:     test.percentage,
      };

      return {
        id:           test.testStatusId,
        testStatusId: test.testStatusId,
        created_at:   test.created_at,
        source:       "testWise" as const,
        exam:         paper?.exam?.name ?? "UNKNOWN",

        math:      buildSubject(findSub("Mathematics")),
        physics:   buildSubject(findSub("Physics")),
        chemistry: buildSubject(findSub("Chemistry")),

        overAllAnalytics,
        questionTypes,

        paperMeta: {
          id:             paper?.id             ?? null,
          year:           paper?.year           ?? null,
          month:          paper?.month          ?? null,
          day:            paper?.day            ?? null,
          date:           paper?.date           ?? null,
          shift:          paper?.shift          ?? null,
          mode:           paper?.mode           ?? null,
          totalMarks:     paper?.totalMarks     ?? null,
          totalDuration:  paper?.totalDuration  ?? null,
          totalQuestions: paper?.totalQuestions ?? null,
        },

        chapterWise: chaptersByTest[test.testStatusId] || [],
      };
    });
  }

  async chapterWiseSnapshots(studentId: string) {
    return this.db.testChapterAnalytics.findMany({
      where:   { studentId },
      orderBy: { created_at: "desc" },
    });
  }

  async getFullTestSummaryReport(testStatusId: string, studentId: string) {
    const testSummary = await this.db.testAttemptSummary.findFirst({
      where:   { testStatusId, studentId },
      include: {
        subjectResults:      true,
        questionTypeResults: true,
        testStatus: {
          include: {
            papers: { include: { exam: true } },
            testQuestionStatus: {
              include: {
                questions: {
                  include: {
                    subjects: true,
                    chapters: true,
                  }
                }
              }
            },
          },
        },
      },
    });

    if (!testSummary) return null;

    const getSub = (name: SubjectName) =>
      testSummary.subjectResults.find((s) => s.subjectName === name);

    const buildStat = (s: ReturnType<typeof getSub>) =>
      s ? {
        totalQuestions: s.totalQuestions,
        attempt:        s.attempted,
        marks:          s.marks,
        timeTaken:      s.timeTaken,
        positiveMarks:  s.positiveMarks,
        paritalMarks:   s.partialMarks,  
        negativeMarks:  s.negativeMarks,
        correct:        s.correct,
        partial:        s.partial,
        wrong:          s.wrong,
        accuracy:       s.accuracy,
      } : null;

    const questionTypes: Record<string, any> = {};
    for (const qt of testSummary.questionTypeResults) {
      questionTypes[qt.questionType] = {
        totalQuestions: qt.totalQuestions,
        attempt:        qt.attempted,
        marks:          qt.marks,
        timeTaken:      qt.timeTaken,
        positiveMarks:  qt.positiveMarks,
        partialMarks:   qt.partialMarks,
        negativeMarks:  qt.negativeMarks,
        correct:        qt.correct,
        partial:        qt.partial,
        wrong:          qt.wrong,
        accuracy:       qt.accuracy,
      };
    }

    const chapterSnapshots = await this.db.testChapterAnalytics.findMany({
      where: { testStatusId, studentId },
    });

    const paper = testSummary.testStatus.papers;
    const math  = getSub("Mathematics");
    const phy   = getSub("Physics");
    const chem  = getSub("Chemistry");

    const finalVerdict = testSummary.testStatus.testQuestionStatus.map(att => {
      const q = att.questions;
      return {
        questionId:         q.id,
        type:               q.type,
        isVisited:          att.isVisited,
        timeSpent:          att.timeSpent,
        markedForReview:    att.markedForReview,
        userAnswer:         att.userAnswer,
        verdict:            att.isCorrect ? "correct" : (att.marksObtained > 0 ? "partial" : (att.isVisited ? "wrong" : "notAnswered")),
        marks:              att.marksObtained,
        totalPositiveMarks: q.positiveMarks,
        totalNegativeMarks: q.negativeMarks,
        subject:            q.subjects?.name ?? "Mathematics",
        chapterId:          q.chapters?.id   ?? null,
        chapterName:        q.chapters?.name ?? null,
      };
    });

    return {
      exam:       paper.exam.name,
      created_at: testSummary.created_at,

      math:      buildStat(math),
      physics:   buildStat(phy),
      chemistry: buildStat(chem),

      overall: {
        totalQuestions:
          (math?.totalQuestions ?? 0) +
          (phy?.totalQuestions  ?? 0) +
          (chem?.totalQuestions ?? 0),
        totalAttempted:
          (math?.attempted ?? 0) +
          (phy?.attempted  ?? 0) +
          (chem?.attempted ?? 0),
        totalCorrect:
          (math?.correct ?? 0) + (phy?.correct ?? 0) + (chem?.correct ?? 0),
        totalPartial:
          (math?.partial ?? 0) + (phy?.partial ?? 0) + (chem?.partial ?? 0),
        overallAccuracy:        testSummary.accuracy,
        totalTimeTaken:         testSummary.timeTaken,
        averageTimePerQuestion: testSummary.avgTimePerQ,
        totalScore:             testSummary.totalScore,
        maxScore:               testSummary.maxScore,
        percentage:             testSummary.percentage,
      },

      questionTypes,

      chapterWise: chapterSnapshots.map((ch) => ({
        chapterId:      ch.chapterId,
        chapterName:    ch.chapterName,
        subjectName:    ch.subjectName,
        totalQuestions: ch.totalQuestions,
        attempt:        ch.attempt,
        correct:        ch.correct,
        partial:        ch.partial,
        wrong:          ch.wrong,
        positiveMarks:  ch.positiveMarks,
        maxMarks:       ch.maxPossible, // or whatever the source had, wait... in chapterSnapshots we had `ch.maxPossible`
        partialMarks:   ch.partialMarks,
        negativeMarks:  ch.negativeMarks,
        marks:          ch.marksEarned,
        timeTaken:      ch.timeTaken,
        accuracy:       ch.accuracy,
      })),

      finalVerdict,

      paperMeta: {
        year:           paper.year           ?? null,
        month:          paper.month          ?? null,
        day:            paper.day            ?? null,
        date:           paper.date           ?? null,
        shift:          paper.shift          ?? null,
        mode:           paper.mode           ?? null,
        totalMarks:     paper.totalMarks     ?? null,
        totalDuration:  paper.totalDuration  ?? null,
        totalQuestions: paper.totalQuestions ?? null,
      },
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PERSIST — main transaction
  // ══════════════════════════════════════════════════════════════════════════

  async persistTestAnalytics(
    testStatusId: string,
    studentId:    string,
    report:       SummaryReport,
  ) {
    const { exam, math, physics, chemistry, chapterWise } = report;

    // Resolve subjectIds
    const subjects = await this.db.subjects.findMany({ select: { id: true, name: true } });
    const subjectIdMap: Record<string, string> = {};
    for (const s of subjects) subjectIdMap[s.name] = s.id;

    const mathId  = subjectIdMap["Mathematics"];
    const phyId   = subjectIdMap["Physics"];
    const chemId  = subjectIdMap["Chemistry"];

    if (!mathId || !phyId || !chemId) {
      throw new Error("One or more subjects not found in DB");
    }

    const subjectMap = {
      Mathematics: { subjectId: mathId,  stats: math },
      Physics:     { subjectId: phyId,   stats: physics },
      Chemistry:   { subjectId: chemId,  stats: chemistry },
    };

    // ~10 statements instead of ~80 (step 3.3): one multi-row upsert per
    // table. Returns false if another run already saved this test.
    return await this.db.$transaction(
      async (tx) => {
        // Claim the test first. The running totals below are *added to*, so
        // they must be written once per test: a duplicate job (re-queue
        // sweep, redelivery) finds isAnalyzed already set and stops. The
        // row lock also makes a concurrent duplicate wait for this one.
        const claimed = await tx.testStatus.updateMany({
          where: { id: testStatusId, isAnalyzed: false },
          data:  { isAnalyzed: true, updated_at: new Date() },
        });
        if (claimed.count === 0) return false;

        const _tx = tx as unknown as PrismaClient;
        await this.writeTestAttemptSummary(_tx, testStatusId, studentId, report);

        const now = new Date();
        if (chapterWise.length > 0) {
          // Totals first: the per-test snapshot rows reference them (FK).
          await tx.$executeRaw(chapterTotalsUpsert(studentId, exam, chapterWise, now));
          await tx.$executeRaw(chapterSnapshotsUpsert(testStatusId, studentId, exam, chapterWise, now));
        }
        await tx.$executeRaw(subjectTotalsUpsert(
          studentId,
          Object.values(subjectMap) as { subjectId: string; stats: SubjectStats }[],
          now,
        ));
        await tx.$executeRaw(overallTotalsUpsert(studentId, report, now));
        await tx.$executeRaw(examTotalsUpsert(studentId, report, now));
        return true;
      },
      { maxWait: 8000, timeout: 80000 },
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  // WRITE HELPERS — test analytics
  // ══════════════════════════════════════════════════════════════════════════

  private writeTestAttemptSummary(
    tx:          PrismaClient,
    testStatusId: string,
    studentId:   string,
    report:      SummaryReport,
  ) {
    const { overall, math, physics, chemistry, questionTypes } = report;

    const totalScore   = math.marks + physics.marks + chemistry.marks;
    const totalMaxMark = math.maxMarks + physics.maxMarks + chemistry.maxMarks;
    const percentage   = totalMaxMark > 0
      ? parseFloat(((totalScore / totalMaxMark) * 100).toFixed(4)) : 0;

    // SubjectName enum values that match schema
    const subjectRows: {
      subjectName:    SubjectName;
      totalQuestions: number;
      attempted:      number;
      correct:        number;
      partial:        number;
      wrong:          number;
      marks:          number;
      positiveMarks:  number;
      partialMarks:   number;
      negativeMarks:  number;
      timeTaken:      number;
      accuracy:       number;
    }[] = (
      [
        ["Mathematics", math],
        ["Physics",     physics],
        ["Chemistry",   chemistry],
      ] as [SubjectName, SubjectStats][]
    ).map(([name, s]) => ({
      subjectName:    name,
      totalQuestions: s.totalQuestions,
      attempted:      s.attempt,
      correct:        s.correct,
      partial:        s.partial,
      wrong:          s.wrong,
      marks:          s.marks,
      positiveMarks:  s.positiveMarks,
      maxMarks:       s.maxMarks,
      partialMarks:   s.paritalMarks,  // typo kept
      negativeMarks:  s.negativeMarks,
      timeTaken:      s.timeTaken,
      accuracy:       s.accuracy,
    }));

    // questionType enum values from your schema e.g. "SingleCorrect"
    const qtRows: {
      questionType:   questionType;
      totalQuestions: number;
      attempted:      number;
      correct:        number;
      partial:        number;
      wrong:          number;
      marks:          number;
      positiveMarks:  number;
      partialMarks:   number;
      negativeMarks:  number;
      timeTaken:      number;
      accuracy:       number;
    }[] = Object.entries(questionTypes).map(([type, qt]) => ({
      questionType:   type as questionType,
      totalQuestions: qt.totalQuestions,
      attempted:      qt.attempt,
      correct:        qt.correct,
      partial:        qt.partial,
      wrong:          qt.wrong,
      marks:          qt.marks,
      positiveMarks:  qt.positiveMarks,
      partialMarks:   qt.partialMarks,
      negativeMarks:  qt.negativeMarks,
      timeTaken:      qt.timeTaken,
      accuracy:       qt.accuracy,
    }));

    return tx.testAttemptSummary.upsert({
      where:  { testStatusId },
      create: {
        testStatusId,
        studentId,
        totalScore,
        maxScore:    totalMaxMark,
        percentage,
        accuracy:    overall.overallAccuracy,
        timeTaken:   overall.totalTimeTaken,
        avgTimePerQ: overall.averageTimePerQuestion,
        subjectResults:      { create: subjectRows },
        questionTypeResults: { create: qtRows },
      },
      update: {
        totalScore,
        maxScore:    totalMaxMark,
        percentage,
        accuracy:    overall.overallAccuracy,
        timeTaken:   overall.totalTimeTaken,
        avgTimePerQ: overall.averageTimePerQuestion,
        subjectResults: {
          deleteMany: {},
          create:     subjectRows,
        },
        questionTypeResults: {
          deleteMany: {},
          create:     qtRows,
        },
      },
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STREAK
  // ══════════════════════════════════════════════════════════════════════════

  async updateStreak(studentId: string, currentStreak: number, maxStreak: number): Promise<void> {
    await this.db.studentProfile.update({
      where: { id: studentId },
      data:  { streak: currentStreak, maximumStreak: maxStreak },
    });
  }

  async resetStreak(studentId: string): Promise<void> {
    await this.db.studentProfile.update({
      where: { id: studentId },
      data: { streak: 0 },
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PRACTICE ANALYTICS
  // ══════════════════════════════════════════════════════════════════════════

  async persistPracticeAnalytics(
    studentId: string,
    subjectId: string,
    result: {
      questionId:    string;
      verdict:       string;
      marks:         number;
      positiveMarks: number;
      type:          string;
      timeSpent:     number;
      userAnswer:    string[];
      isVisited:     boolean;
      chapterId:     string | null;
      examName:      string | null;
    },
    options: { persistAttemptRecord?: boolean } = {},
  ): Promise<void> {
    if (!result.isVisited) return;

    const isCorrect = result.verdict === "correct";
    const shouldPersistAttemptRecord = options.persistAttemptRecord ?? true;

    await this.db.$transaction(async (tx) => {
      const _tx    = tx as unknown as PrismaClient;
      const now    = new Date();
      const today  = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

      await Promise.all([
        // Attempt record
        shouldPersistAttemptRecord
          ? _tx.chapterWiseQuestionAttemptStatus.create({
              data: {
                questionId:     result.questionId,
                studentId,
                questionStatus: result.isVisited ? "answered" : "notAnswered",
                isCorrect,
                marksObtained:  result.marks,
                timeSpent:      result.timeSpent,
                userAnswer:     result.userAnswer,
                isAnalyzed:     true,
              },
            })
          : Promise.resolve(),

        // Overall
        _tx.studentOverallAnalytics.upsert({
          where:  { studentId },
          create: {
            studentId,
            practiceAttempts:       1,
            practiceTimeSpent:      result.timeSpent,
            practiceMarksEarned:    result.marks,
            practiceMaxPossible:    result.positiveMarks,
            uniquePracticeAttempts: 1,
          },
          update: {
            practiceAttempts:       { increment: 1 },
            practiceTimeSpent:      { increment: result.timeSpent },
            practiceMarksEarned:    { increment: result.marks },
            practiceMaxPossible:    { increment: result.positiveMarks },
            uniquePracticeAttempts: { increment: 1 },
            updated_at: new Date(),
          },
        }),

        // Subject
        _tx.subjectAnalytics.upsert({
          where:  { studentId_subjectId: { studentId, subjectId } },
          create: {
            studentId,
            subjectId,
            practiceAttempts:    1,
            practiceTimeSpent:   result.timeSpent,
            practiceMarksEarned: result.marks,
            practiceMaxPossible: result.positiveMarks,
          },
          update: {
            practiceAttempts:    { increment: 1 },
            practiceTimeSpent:   { increment: result.timeSpent },
            practiceMarksEarned: { increment: result.marks },
            practiceMaxPossible: { increment: result.positiveMarks },
            updated_at: new Date(),
          },
        }),

        // Question type
        _tx.studentQuestionAnalytics.upsert({
          where:  { studentId_questioType: { studentId, questioType: result.type as questionType } },
          create: {
            studentId,
            questioType:         result.type as questionType,
            practiceAttempts:    1,
            practiceTimeSpent:   result.timeSpent,
            practiceMarksEarned: result.marks,
            practiceMaxPossible: result.positiveMarks,
          },
          update: {
            practiceAttempts:    { increment: 1 },
            practiceTimeSpent:   { increment: result.timeSpent },
            practiceMarksEarned: { increment: result.marks },
            practiceMaxPossible: { increment: result.positiveMarks },
            updated_at: new Date(),
          },
        }),

        // Daily log
        _tx.dailyActivityLog.upsert({
          where:  { studentId_date: { studentId, date: today } },
          create: {
            studentId,
            date:             today,
            questionsSolved:  1,
            questionsCorrect: isCorrect ? 1 : 0,
            timeSpent:        result.timeSpent,
          },
          update: {
            questionsSolved:  { increment: 1 },
            questionsCorrect: { increment: isCorrect ? 1 : 0 },
            timeSpent:        { increment: result.timeSpent },
          },
        }),

        result.examName
          ? _tx.examAnalytics.upsert({
              where: {
                studentId_examName: {
                  studentId,
                  examName: result.examName as ExamName,
                },
              },
              create: {
                studentId,
                examName: result.examName as ExamName,
                practiceAttempts: 1,
                practiceTimeSpent: result.timeSpent,
                practiceMarksEarned: result.marks,
                practiceMaxPossible: result.positiveMarks,
              },
              update: {
                practiceAttempts: { increment: 1 },
                practiceTimeSpent: { increment: result.timeSpent },
                practiceMarksEarned: { increment: result.marks },
                practiceMaxPossible: { increment: result.positiveMarks },
                updated_at: new Date(),
              },
            })
          : Promise.resolve(),

        // Chapter (only if both chapterId and examName present)
        result.chapterId && result.examName
          ? (() => {
              const isJeeMain     = result.examName === "JEE_MAIN";
              const isJeeAdvanced = result.examName === "JEE_ADVANCED";
              const isWrong       = result.verdict === "wrong";
              const isPartial     = result.verdict === "partial";

              const mainC = isJeeMain ? {
                practiceJeeMainAttempts:    1,
                practiceJeeMainTimeSpent:   result.timeSpent,
                practiceJeeMainMarksEarned: result.marks,
                practiceJeeMainMaxPossible: result.positiveMarks,
                practiceJeeMainCorrect:     isCorrect  ? 1 : 0,
                practiceJeeMainWrong:       isWrong    ? 1 : 0,
                practiceJeeMainPartial:     isPartial  ? 1 : 0,
              } : {};

              const advC = isJeeAdvanced ? {
                practiceJeeAdvancedAttempts:    1,
                practiceJeeAdvancedTimeSpent:   result.timeSpent,
                practiceJeeAdvancedMarksEarned: result.marks,
                practiceJeeAdvancedMaxPossible: result.positiveMarks,
                practiceJeeAdvancedCorrect:     isCorrect  ? 1 : 0,
                practiceJeeAdvancedWrong:       isWrong    ? 1 : 0,
                practiceJeeAdvancedPartial:     isPartial  ? 1 : 0,
              } : {};

              const mainU = isJeeMain ? {
                practiceJeeMainAttempts:    { increment: 1 },
                practiceJeeMainTimeSpent:   { increment: result.timeSpent },
                practiceJeeMainMarksEarned: { increment: result.marks },
                practiceJeeMainMaxPossible: { increment: result.positiveMarks },
                practiceJeeMainCorrect:     { increment: isCorrect  ? 1 : 0 },
                practiceJeeMainWrong:       { increment: isWrong    ? 1 : 0 },
                practiceJeeMainPartial:     { increment: isPartial  ? 1 : 0 },
              } : {};

              const advU = isJeeAdvanced ? {
                practiceJeeAdvancedAttempts:    { increment: 1 },
                practiceJeeAdvancedTimeSpent:   { increment: result.timeSpent },
                practiceJeeAdvancedMarksEarned: { increment: result.marks },
                practiceJeeAdvancedMaxPossible: { increment: result.positiveMarks },
                practiceJeeAdvancedCorrect:     { increment: isCorrect  ? 1 : 0 },
                practiceJeeAdvancedWrong:       { increment: isWrong    ? 1 : 0 },
                practiceJeeAdvancedPartial:     { increment: isPartial  ? 1 : 0 },
              } : {};

              return _tx.chapterAnalytics.upsert({
                where:  { studentId_chapterId: { studentId, chapterId: result.chapterId! } },
                create: { studentId, chapterId: result.chapterId!, ...mainC, ...advC },
                update: { ...mainU, ...advU, updated_at: new Date() },
              });
            })()
          : Promise.resolve(),
      ]);
    });



    
  }



  
}




export const analytics = new Analytics(database);

// ════════════════════════════════════════════════════════════════════════════
// Bulk upserts for persistTestAnalytics (step 3.3). Column names are fixed
// strings from this file (never user input); values are bound parameters.
// VALUES(col) in ON DUPLICATE KEY UPDATE works on TiDB, MySQL and MariaDB.
// ════════════════════════════════════════════════════════════════════════════

const sqlTime = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v: unknown) => Math.round(num(v));

/** Running per-chapter test totals (ChapterAnalytics), one row per chapter. */
export function chapterTotalsUpsert(
  studentId: string, examName: ExamName, chapterWise: ChapterStat[], now: Date,
): Prisma.Sql {
  const p = examName === "JEE_ADVANCED" ? "testJeeAdvanced" : "testJeeMain";
  const cols = ["Attempts", "TimeSpent", "MarksEarned", "MaxPossible", "Correct", "Wrong", "Partial"].map((c) => p + c);
  const rows = chapterWise.map((ch) => Prisma.sql`(${randomUUID()}, ${studentId}, ${ch.chapterId},
    ${int(ch.attempt)}, ${int(ch.timeTaken)}, ${num(ch.marks)}, ${num(ch.maxMarks)},
    ${int(ch.correct)}, ${int(ch.wrong)}, ${int(ch.partial)}, ${sqlTime(now)})`);
  return Prisma.sql`
    INSERT INTO ChapterAnalytics (id, studentId, chapterId, ${Prisma.raw(cols.join(", "))}, updated_at)
    VALUES ${Prisma.join(rows)}
    ON DUPLICATE KEY UPDATE ${Prisma.raw(cols.map((c) => `${c} = ${c} + VALUES(${c})`).join(", "))},
      updated_at = VALUES(updated_at)`;
}

/** This test's per-chapter snapshot (TestChapterAnalytics). Replaces, not adds. */
export function chapterSnapshotsUpsert(
  testStatusId: string, studentId: string, examName: ExamName, chapterWise: ChapterStat[], now: Date,
): Prisma.Sql {
  const rows = chapterWise.map((ch) => Prisma.sql`(${randomUUID()}, ${studentId}, ${ch.chapterId}, ${testStatusId},
    ${examName}, ${ch.chapterName}, ${ch.subjectName}, ${int(ch.totalQuestions)},
    ${int(ch.attempt)}, ${int(ch.correct)}, ${int(ch.partial)}, ${int(ch.wrong)},
    ${num(ch.marks)}, ${num(ch.positiveMarks)}, ${num(ch.positiveMarks)}, ${num(ch.partialMarks)},
    ${num(ch.negativeMarks)}, ${int(ch.timeTaken)}, ${num(ch.accuracy)}, ${sqlTime(now)})`);
  const upd = ["attempt", "correct", "partial", "wrong", "marksEarned", "maxPossible", "positiveMarks",
    "partialMarks", "negativeMarks", "timeTaken", "accuracy"];
  return Prisma.sql`
    INSERT INTO TestChapterAnalytics
      (id, studentId, chapterId, testStatusId, examName, chapterName, subjectName, totalQuestions,
       attempt, correct, partial, wrong, marksEarned, maxPossible, positiveMarks, partialMarks,
       negativeMarks, timeTaken, accuracy, created_at)
    VALUES ${Prisma.join(rows)}
    ON DUPLICATE KEY UPDATE ${Prisma.raw(upd.map((c) => `${c} = VALUES(${c})`).join(", "))}`;
}

/** Running per-subject test totals (SubjectAnalytics), 3 rows. */
export function subjectTotalsUpsert(
  studentId: string, subjects: { subjectId: string; stats: SubjectStats }[], now: Date,
): Prisma.Sql {
  const rows = subjects.map(({ subjectId, stats }) => Prisma.sql`(${randomUUID()}, ${studentId}, ${subjectId},
    ${int(stats.attempt)}, ${int(stats.timeTaken)}, ${num(stats.marks)}, ${num(stats.maxMarks)}, ${sqlTime(now)})`);
  const cols = ["testAttempts", "testTimeSpent", "testMarksEarned", "testMaxPossible"];
  return Prisma.sql`
    INSERT INTO SubjectAnalytics (id, studentId, subjectId, ${Prisma.raw(cols.join(", "))}, updated_at)
    VALUES ${Prisma.join(rows)}
    ON DUPLICATE KEY UPDATE ${Prisma.raw(cols.map((c) => `${c} = ${c} + VALUES(${c})`).join(", "))},
      updated_at = VALUES(updated_at)`;
}

function totals(report: SummaryReport) {
  const { math, physics, chemistry } = report;
  return {
    marks: num(math.marks) + num(physics.marks) + num(chemistry.marks),
    max: num(math.maxMarks) + num(physics.maxMarks) + num(chemistry.maxMarks),
  };
}

/** Student's overall running test totals (StudentOverallAnalytics). */
export function overallTotalsUpsert(studentId: string, report: SummaryReport, now: Date): Prisma.Sql {
  const { overall } = report;
  const t = totals(report);
  return Prisma.sql`
    INSERT INTO StudentOverallAnalytics
      (id, studentId, testAttempts, testTimeSpent, testMarksEarned, testMaxPossible, uniqueTestAttempts, updated_at)
    VALUES (${randomUUID()}, ${studentId}, ${int(overall.totalAttempted)}, ${int(overall.totalTimeTaken)},
      ${t.marks}, ${t.max}, ${int(overall.totalAttempted)}, ${sqlTime(now)})
    ON DUPLICATE KEY UPDATE
      testAttempts = testAttempts + VALUES(testAttempts),
      testTimeSpent = testTimeSpent + VALUES(testTimeSpent),
      testMarksEarned = testMarksEarned + VALUES(testMarksEarned),
      testMaxPossible = testMaxPossible + VALUES(testMaxPossible),
      uniqueTestAttempts = uniqueTestAttempts + VALUES(uniqueTestAttempts),
      updated_at = VALUES(updated_at)`;
}

/** Per-exam running test totals (ExamAnalytics). */
export function examTotalsUpsert(studentId: string, report: SummaryReport, now: Date): Prisma.Sql {
  const { exam, overall } = report;
  const t = totals(report);
  return Prisma.sql`
    INSERT INTO ExamAnalytics
      (id, studentId, examName, testAttempts, testTimeSpent, testMarksEarned, testMaxPossible, testsCompleted, updated_at)
    VALUES (${randomUUID()}, ${studentId}, ${exam}, ${int(overall.totalAttempted)}, ${int(overall.totalTimeTaken)},
      ${t.marks}, ${t.max}, 1, ${sqlTime(now)})
    ON DUPLICATE KEY UPDATE
      testAttempts = testAttempts + VALUES(testAttempts),
      testTimeSpent = testTimeSpent + VALUES(testTimeSpent),
      testMarksEarned = testMarksEarned + VALUES(testMarksEarned),
      testMaxPossible = testMaxPossible + VALUES(testMaxPossible),
      testsCompleted = testsCompleted + 1,
      updated_at = VALUES(updated_at)`;
}
