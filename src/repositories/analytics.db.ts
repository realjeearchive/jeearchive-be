import { Prisma, PrismaClient, ExamName, SubjectName, questionType } from "@prisma/client";
import { randomUUID } from "crypto";
import type { PendingAttempt } from "../services/chapterWiseCacheService";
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
        verdict:            storedVerdict(att),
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
        // uniqueTestAttempts = distinct papers completed (step 7.6): +1 only
        // if no other analyzed test of this student is for the same paper.
        const [prev] = await tx.$queryRaw<{ n: bigint | number }[]>`
          SELECT COUNT(*) AS n FROM testStatus o
          JOIN testStatus t ON t.id = ${testStatusId}
          WHERE o.studentId = t.studentId AND o.paperId = t.paperId
            AND o.isAnalyzed = 1 AND o.id <> t.id`;
        const newPaper = Number(prev?.n ?? 0) === 0;
        await tx.$executeRaw(overallTotalsUpsert(studentId, report, now, newPaper));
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

  /**
   * Writes practice attempts and their running totals (step 3.4), each
   * attempt exactly once: rows already in the DB (same attemptId) are
   * skipped, so a retried message or a repeated flush adds nothing.
   * One transaction: 1 read + 1 attempt INSERT + up to 6 multi-row upserts,
   * for any number of attempts. Before: ~17 statements per attempt.
   * Returns how many attempts were new.
   */
  async persistPracticeAttempts(studentId: string, attempts: PendingAttempt[]): Promise<number> {
    const byId = new Map(attempts.filter((a) => a?.attemptId && a.questionId).map((a) => [a.attemptId, a]));
    if (!byId.size) return 0;
    return this.db.$transaction(async (tx) => {
      const existing = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM chapterWiseQuestionAttemptStatus WHERE id IN (${Prisma.join([...byId.keys()])})`);
      for (const { id } of existing) byId.delete(id);
      const fresh = [...byId.values()];
      if (!fresh.length) return 0;
      const now = new Date();
      for (const stmt of [practiceAttemptsInsert(studentId, fresh), ...practiceTotalsUpserts(studentId, fresh, now)]) {
        await tx.$executeRaw(stmt);
      }
      return fresh.length;
    });
  }



  
}




export const analytics = new Analytics(database);

/**
 * A saved answer's verdict, with the meaning evaluatePaper gives it (step
 * 7.4). Before, a visited but unanswered question showed as "wrong" and an
 * answered one never marked visited as "notAnswered".
 */
export function storedVerdict(att: { userAnswer: unknown; isCorrect: boolean; marksObtained: number; status?: string | null }) {
  const ua = att.userAnswer;
  const answered = (Array.isArray(ua) && ua.length > 0) || (ua == null && att.status === "answered");
  if (!answered) return "unattempted";
  if (att.isCorrect) return "correct";
  return att.marksObtained > 0 ? "partial" : "wrong";
}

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

/**
 * Student's overall running test totals (StudentOverallAnalytics).
 * testAttempts counts questions attempted; uniqueTestAttempts counts
 * distinct papers completed (before step 7.6 it also added questions).
 */
export function overallTotalsUpsert(studentId: string, report: SummaryReport, now: Date, newPaper = true): Prisma.Sql {
  const { overall } = report;
  const t = totals(report);
  const papers = newPaper ? 1 : 0;
  return Prisma.sql`
    INSERT INTO StudentOverallAnalytics
      (id, studentId, testAttempts, testTimeSpent, testMarksEarned, testMaxPossible, uniqueTestAttempts, updated_at)
    VALUES (${randomUUID()}, ${studentId}, ${int(overall.totalAttempted)}, ${int(overall.totalTimeTaken)},
      ${t.marks}, ${t.max}, ${papers}, ${sqlTime(now)})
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

// ════════════════════════════════════════════════════════════════════════════
// Practice attempts (step 3.4). Same totals as the old per-attempt upserts:
// attempts without subjectId/type get a row but no totals; exam totals need
// examName; chapter totals need chapterId + examName.
// ════════════════════════════════════════════════════════════════════════════

const practiceVerdict = (a: PendingAttempt) => a.verdict ?? (a.isCorrect ? "correct" : "wrong");
const practiceMarks = (a: PendingAttempt) => num(a.marksObtained ?? a.marks ?? 0);

/** The attempt rows themselves (id = attemptId). */
export function practiceAttemptsInsert(studentId: string, attempts: PendingAttempt[]): Prisma.Sql {
  const rows = attempts.map((a) => Prisma.sql`(${a.attemptId}, ${a.questionId}, ${studentId},
    ${a.status || "answered"}, ${a.isCorrect ? 1 : 0}, ${practiceMarks(a)}, ${int(a.timeSpent)},
    ${JSON.stringify(Array.isArray(a.userAnswer) ? a.userAnswer.map(String) : [])},
    ${sqlTime(new Date(a.timestamp || Date.now()))}, 0)`);
  return Prisma.sql`
    INSERT INTO chapterWiseQuestionAttemptStatus
      (id, questionId, studentId, questionStatus, isCorrect, marksObtained, timeSpent, userAnswer, created_at, isAnalyzed)
    VALUES ${Prisma.join(rows)}`;
}

type Sums = { n: number; time: number; marks: number; max: number; correct: number; wrong: number; partial: number };
const emptySums = (): Sums => ({ n: 0, time: 0, marks: 0, max: 0, correct: 0, wrong: 0, partial: 0 });
function addTo(map: Map<string, Sums>, key: string, a: PendingAttempt) {
  const s = map.get(key) ?? emptySums();
  addSums(s, a);
  map.set(key, s);
}
function addSums(s: Sums, a: PendingAttempt) {
  const v = practiceVerdict(a);
  s.n += 1;
  s.time += int(a.timeSpent);
  s.marks += practiceMarks(a);
  s.max += num(a.positiveMarks);
  s.correct += v === "correct" ? 1 : 0;
  s.wrong += v === "wrong" ? 1 : 0;
  s.partial += v === "partial" ? 1 : 0;
}

const PRACTICE_COLS = ["practiceAttempts", "practiceTimeSpent", "practiceMarksEarned", "practiceMaxPossible"];
const addCols = (cols: string[]) => cols.map((c) => `${c} = ${c} + VALUES(${c})`).join(", ");
const sumVals = (s: Sums) => Prisma.sql`${s.n}, ${s.time}, ${s.marks}, ${s.max}`;

/** Running totals for a batch of new practice attempts: one upsert per table. */
export function practiceTotalsUpserts(studentId: string, attempts: PendingAttempt[], now: Date): Prisma.Sql[] {
  const counted = attempts.filter((a) => a.subjectId && a.type);
  if (!counted.length) return [];
  const t = sqlTime(now);
  const overall = new Map<string, Sums>(), subject = new Map<string, Sums>(), qtype = new Map<string, Sums>();
  const day = new Map<string, Sums>(), exam = new Map<string, Sums>(), chapter = new Map<string, { main: Sums; adv: Sums }>();
  for (const a of counted) {
    addTo(overall, "all", a);
    addTo(subject, String(a.subjectId), a);
    addTo(qtype, String(a.type), a);
    const d = new Date(a.timestamp || now.getTime());
    addTo(day, sqlTime(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))), a);
    if (a.examName) addTo(exam, String(a.examName), a);
    if (a.chapterId && a.examName) {
      // Other exams still get the (empty) row, as before.
      const c = chapter.get(a.chapterId) ?? { main: emptySums(), adv: emptySums() };
      if (a.examName === "JEE_MAIN") addSums(c.main, a);
      if (a.examName === "JEE_ADVANCED") addSums(c.adv, a);
      chapter.set(a.chapterId, c);
    }
  }
  const o = overall.get("all")!;
  const out: Prisma.Sql[] = [
    Prisma.sql`
      INSERT INTO StudentOverallAnalytics (id, studentId, ${Prisma.raw(PRACTICE_COLS.join(", "))}, uniquePracticeAttempts, updated_at)
      VALUES (${randomUUID()}, ${studentId}, ${sumVals(o)}, ${o.n}, ${t})
      ON DUPLICATE KEY UPDATE ${Prisma.raw(addCols([...PRACTICE_COLS, "uniquePracticeAttempts"]))}, updated_at = VALUES(updated_at)`,
    Prisma.sql`
      INSERT INTO SubjectAnalytics (id, studentId, subjectId, ${Prisma.raw(PRACTICE_COLS.join(", "))}, updated_at)
      VALUES ${Prisma.join([...subject].map(([k, s]) => Prisma.sql`(${randomUUID()}, ${studentId}, ${k}, ${sumVals(s)}, ${t})`))}
      ON DUPLICATE KEY UPDATE ${Prisma.raw(addCols(PRACTICE_COLS))}, updated_at = VALUES(updated_at)`,
    Prisma.sql`
      INSERT INTO StudentQuestionAnalytics (id, studentId, questioType, ${Prisma.raw(PRACTICE_COLS.join(", "))}, updated_at)
      VALUES ${Prisma.join([...qtype].map(([k, s]) => Prisma.sql`(${randomUUID()}, ${studentId}, ${k}, ${sumVals(s)}, ${t})`))}
      ON DUPLICATE KEY UPDATE ${Prisma.raw(addCols(PRACTICE_COLS))}, updated_at = VALUES(updated_at)`,
    Prisma.sql`
      INSERT INTO DailyActivityLog (id, studentId, date, questionsSolved, questionsCorrect, timeSpent)
      VALUES ${Prisma.join([...day].map(([k, s]) => Prisma.sql`(${randomUUID()}, ${studentId}, ${k}, ${s.n}, ${s.correct}, ${s.time})`))}
      ON DUPLICATE KEY UPDATE ${Prisma.raw(addCols(["questionsSolved", "questionsCorrect", "timeSpent"]))}`,
  ];
  if (exam.size) {
    out.push(Prisma.sql`
      INSERT INTO ExamAnalytics (id, studentId, examName, ${Prisma.raw(PRACTICE_COLS.join(", "))}, updated_at)
      VALUES ${Prisma.join([...exam].map(([k, s]) => Prisma.sql`(${randomUUID()}, ${studentId}, ${k}, ${sumVals(s)}, ${t})`))}
      ON DUPLICATE KEY UPDATE ${Prisma.raw(addCols(PRACTICE_COLS))}, updated_at = VALUES(updated_at)`);
  }
  if (chapter.size) {
    const stats = ["Attempts", "TimeSpent", "MarksEarned", "MaxPossible", "Correct", "Wrong", "Partial"];
    const cols = [...stats.map((c) => "practiceJeeMain" + c), ...stats.map((c) => "practiceJeeAdvanced" + c)];
    const v = (s: Sums) => Prisma.sql`${s.n}, ${s.time}, ${s.marks}, ${s.max}, ${s.correct}, ${s.wrong}, ${s.partial}`;
    out.push(Prisma.sql`
      INSERT INTO ChapterAnalytics (id, studentId, chapterId, ${Prisma.raw(cols.join(", "))}, updated_at)
      VALUES ${Prisma.join([...chapter].map(([k, c]) => Prisma.sql`(${randomUUID()}, ${studentId}, ${k}, ${v(c.main)}, ${v(c.adv)}, ${t})`))}
      ON DUPLICATE KEY UPDATE ${Prisma.raw(addCols(cols))}, updated_at = VALUES(updated_at)`);
  }
  return out;
}
