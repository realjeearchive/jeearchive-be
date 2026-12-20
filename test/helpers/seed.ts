// Test data built with the app's own Prisma client (step 8.1). Every id
// carries a per-run tag so files never step on each other's rows.
import { randomUUID } from "crypto";

export const tag = () => randomUUID().slice(0, 8);

export type SeedQuestion = { id: string; type: string; correct: string[]; subject: string };

const SUBJECTS = ["Physics", "Chemistry", "Mathematics"] as const;
const TYPES: [string, string[]][] = [
  ["SingleCorrect", ["B"]],
  ["MultiCorrect", ["A", "C"]],
  ["Integer", ["7"]],
];

/** One JEE Main paper: 3 subjects × `perSubject` questions, 1 chapter each. */
export async function seedPaper(db: any, t: string, perSubject = 6) {
  const exam = await db.exam.upsert({ where: { name: "JEE_MAIN" }, update: {}, create: { name: "JEE_MAIN" } });
  const paper = await db.papers.create({
    data: { id: `p-${t}`, examId: exam.id, mode: "online", month: "January", day: "Monday", date: "2026-01-22", shift: "Morning", totalDuration: 180 },
  });
  const questions: SeedQuestion[] = [];
  let n = 0;
  for (const name of SUBJECTS) {
    const subject = await db.subjects.upsert({ where: { name }, update: {}, create: { name } });
    const chapter = await db.chapters.create({
      data: { id: `c-${t}-${name}`, name: `${name} ch ${t}`, subjectId: subject.id, group: "g", class: 11, chapterNumber: 1 },
    });
    for (let i = 0; i < perSubject; i++) {
      const [type, correct] = TYPES[i % TYPES.length];
      const id = `q-${t}-${++n}`;
      await db.questions.create({
        data: {
          id, subjectId: subject.id, chapterId: chapter.id, paperId: paper.id, class: 11, content: "q",
          type, questionNumber: n, positiveMarks: 4, negativeMarks: type === "Integer" ? 0 : 1, correctAnswer: correct,
        },
      });
      questions.push({ id, type, correct, subject: name });
    }
  }
  return { paperId: paper.id as string, questions };
}

/** A verified student: user row + studentProfile. */
export async function seedStudent(db: any, t: string) {
  const user = await db.user.create({
    data: { id: `u-${t}`, name: "Test Student", email: `s-${t}@example.test`, password: "x", is_verified: true },
  });
  const profile = await db.studentProfile.create({ data: { id: `s-${t}`, user_id: user.id } });
  return { userId: user.id as string, studentId: profile.id as string };
}
