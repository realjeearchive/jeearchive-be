// One-off repair: tests that were submitted and evaluated (they have a
// TestAttemptSummary, which only the post-submit sync writes) but whose
// status a late autosave flipped back to IN_PROGRESS/PAUSED. Those users see
// "Submit this test to view solutions" forever.
//
// Dry run (default):  npx ts-node scripts/repairRevertedSubmissions.ts
// Apply:              npx ts-node scripts/repairRevertedSubmissions.ts --apply
import { database } from "../src/lib/database";

async function main() {
  const apply = process.argv.includes("--apply");

  const broken = await database.testStatus.findMany({
    where: { status: { not: "COMPLETED" }, summary: { isNot: null } },
    select: { id: true, studentId: true, status: true, updated_at: true },
  });

  console.log(`Found ${broken.length} evaluated test(s) not marked COMPLETED.`);
  broken.slice(0, 20).forEach((t) => console.log(`  ${t.id}  ${t.status}  ${t.updated_at.toISOString()}`));

  if (!apply) {
    console.log("Dry run only. Re-run with --apply to mark them COMPLETED.");
    return;
  }

  const { count } = await database.testStatus.updateMany({
    where: { id: { in: broken.map((t) => t.id) }, status: { not: "COMPLETED" } },
    data: { status: "COMPLETED" },
  });
  console.log(`Marked ${count} test(s) COMPLETED.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => database.$disconnect());
