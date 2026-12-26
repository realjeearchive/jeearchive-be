// =================================================================
// scripts/redriveDlq.ts
// Moves messages from <queue>.dlq back to <queue> (plan step 1.3). The
// admin's Tools page does the same ("Retry"); this is for the terminal.
//
//   npm run script:redrive-dlq -- updateTestDetails_queue --dry-run
//   npm run script:redrive-dlq -- updateTestDetails_queue --limit 50
//   node dist/scripts/redriveDlq.js testEvalution_queue          (in prod)
//
// --dry-run lists what is waiting (attempts, last error) and changes nothing.
// Steps already done on earlier attempts stay marked (x-steps-done), so
// e.g. an email that was already sent is not sent again.
// =================================================================

import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { isWorkQueue, listDeadLetters, redriveDeadLetters, type DeadLetter } from "../rabbitmq/deadLetters";
import { dlqName, WORK_QUEUES } from "../rabbitmq/topology";

const line = (j: DeadLetter) => `attempts=${j.attempts ?? "?"} failedAt=${j.failedAt ?? "?"} key=${j.routingKey} error=${j.error ?? "?"}`;

async function main() {
  const args = process.argv.slice(2);
  const queue = args.find((a) => !a.startsWith("--"));
  const dryRun = args.includes("--dry-run");
  const limitIdx = args.indexOf("--limit");
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Number.MAX_SAFE_INTEGER;

  if (!isWorkQueue(queue)) {
    console.error(`Usage: redriveDlq <queue> [--dry-run] [--limit N]\nQueues: ${Object.keys(WORK_QUEUES).join(", ")}`);
    process.exit(2);
  }

  await rabbitMQClient.connect();
  if (dryRun) {
    const { count, items } = await listDeadLetters(queue, Math.min(limit, 1000));
    for (const j of items) console.info(`[dry-run] ${line(j)}`);
    console.info(`${count} message(s) waiting in ${dlqName(queue)}`);
  } else {
    const { moved } = await redriveDeadLetters(queue, limit, (j) => console.info(`re-driven: ${line(j)}`));
    console.info(`moved ${moved} message(s) from ${dlqName(queue)} to ${queue}`);
  }
  // Give the broker a moment to process the acks before exiting.
  await new Promise((r) => setTimeout(r, 500));
  process.exit(0);
}

main().catch((err) => {
  console.error("redriveDlq failed:", err);
  process.exit(1);
});
