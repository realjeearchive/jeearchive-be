// Load-test accounts and paper (plan step 8.2). NEVER run against production.
//
//   LOADTEST_PASSWORD=... DATABASE_URL=... [DB_DRIVER=tcp] npm run loadtest:seed
//
// Creates LOADTEST_STUDENTS (default 300) verified students
// loadtest-<n>@loadtest.invalid with LOADTEST_PASSWORD, and a 75-question JEE
// Main paper (or reuses LOADTEST_PAPER_ID). Re-running is safe: existing
// accounts are reused. Prints the paper id for `npm run loadtest`.
// Refuses a non-local database unless LOADTEST_TARGET=staging, and always
// refuses when DATABASE_URL_PRODUCTION is set.
import bcrypt from "bcrypt";
import { database } from "../../src/lib/database";
import { questionMetaCache } from "../../src/services/questionMetaCache";

const STUDENTS = Number(process.env.LOADTEST_STUDENTS ?? 300);
const PASSWORD = process.env.LOADTEST_PASSWORD ?? "";
const db: any = database;

function guard() {
  if (process.env.DATABASE_URL_PRODUCTION) throw new Error("DATABASE_URL_PRODUCTION is set: refusing (production).");
  if (!PASSWORD || PASSWORD.length < 12) throw new Error("Set LOADTEST_PASSWORD (12+ characters).");
  const host = new URL(process.env.DATABASE_URL ?? "mysql://missing").hostname;
  const local = ["localhost", "127.0.0.1", "::1"].includes(host);
  if (!local && process.env.LOADTEST_TARGET !== "staging") {
    throw new Error(`Database host ${host} is not local. For a staging DB set LOADTEST_TARGET=staging (never production).`);
  }
  console.log(`Seeding ${STUDENTS} load-test students on DB host ${host}`);
}

async function paper(): Promise<string> {
  if (process.env.LOADTEST_PAPER_ID) {
    const n = await db.questions.count({ where: { paperId: process.env.LOADTEST_PAPER_ID } });
    if (!n) throw new Error(`Paper ${process.env.LOADTEST_PAPER_ID} has no questions.`);
    return process.env.LOADTEST_PAPER_ID;
  }
  const id = "loadtest-paper";
  if (await db.papers.findUnique({ where: { id } })) return id;
  const exam = await db.exam.upsert({ where: { name: "JEE_MAIN" }, update: {}, create: { name: "JEE_MAIN" } });
  await db.papers.create({ data: { id, examId: exam.id, mode: "online", month: "January", day: "Monday", date: "2000-01-01", shift: "Morning", totalDuration: 180 } });
  let n = 0;
  for (const name of ["Physics", "Chemistry", "Mathematics"]) {
    const subject = await db.subjects.upsert({ where: { name }, update: {}, create: { name } });
    const chapter = await db.chapters.upsert({
      where: { name: `Load test ${name}` }, update: {},
      create: { name: `Load test ${name}`, subjectId: subject.id, group: "loadtest", class: 11, chapterNumber: 999 },
    });
    // JEE Main: 20 single-correct + 5 numerical per subject.
    for (let i = 0; i < 25; i++) {
      const integer = i >= 20;
      await db.questions.create({
        data: {
          id: `loadtest-q${++n}`, subjectId: subject.id, chapterId: chapter.id, paperId: id, class: 11,
          content: `Load test question ${n}`, type: integer ? "Integer" : "SingleCorrect", questionNumber: n,
          positiveMarks: 4, negativeMarks: integer ? 0 : 1, correctAnswer: integer ? ["7"] : ["B"],
        },
      });
    }
  }
  await questionMetaCache.invalidate();
  return id;
}

async function main() {
  guard();
  const paperId = await paper();
  const hash = await bcrypt.hash(PASSWORD, 10);
  let created = 0;
  for (let i = 1; i <= STUDENTS; i++) {
    const email = `loadtest-${i}@loadtest.invalid`;
    const user = await db.user.upsert({
      where: { email }, update: { password: hash, is_verified: true },
      create: { name: `Load test ${i}`, email, password: hash, is_verified: true },
    });
    const had = await db.studentProfile.findUnique({ where: { user_id: user.id } });
    if (!had) {
      await db.studentProfile.create({ data: { user_id: user.id } });
      created++;
    }
  }
  console.log(`Done: ${STUDENTS} students (${created} new). Paper: ${paperId}`);
  console.log(`Next: LOADTEST_PAPER_ID=${paperId} npm run loadtest`);
}

main()
  .catch((e) => {
    console.error(e?.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => database.$disconnect().then(() => process.exit()));
