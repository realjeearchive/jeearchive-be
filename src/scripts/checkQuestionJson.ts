// Finds questions whose JSON columns Prisma can't read (was fix_db.ts in the
// repo root; moved in step 6.3). Read-only.
//   npm run script:check-question-json
import { database } from "../lib/database";

async function main() {
  try {
    console.log("Fetching all question IDs...");
    const rawIds = await database.$queryRaw<{ id: string }[]>`SELECT id FROM questions`;
    console.log(`Found ${rawIds.length} questions. Checking each with Prisma...`);

    let errorCount = 0;
    for (const { id: qid } of rawIds) {
      try {
        await database.questions.findUnique({ where: { id: qid } });
      } catch (err: any) {
        const message = String(err?.message ?? "");
        if (message.includes("JSON") || message.includes("serialize")) {
          console.log(`\nFound corrupt JSON in question: ${qid}`);
          // Parameterised (the old version built this SQL from the id string).
          const rawData = await database.$queryRaw<any[]>`
            SELECT
              id,
              CAST(correctAnswer AS CHAR) as ca,
              CAST(image AS CHAR) as img,
              CAST(comprehensionImage AS CHAR) as ci
            FROM questions
            WHERE id = ${qid}
          `;
          console.log("Raw DB Row cast to string:");
          console.log(rawData[0]);
          errorCount++;
        }
      }
    }

    console.log(`\nFinished checking all questions. Found ${errorCount} errors.`);
  } catch (error) {
    console.error("Error in script:", error);
  } finally {
    await database.$disconnect();
  }
}

main();
