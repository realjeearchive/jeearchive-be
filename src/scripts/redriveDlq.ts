// =================================================================
// scripts/redriveDlq.ts
// Moves messages from <queue>.dlq back to <queue> (plan step 1.3).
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
import { dlqName, MAIN_EXCHANGE, WORK_QUEUES } from "../rabbitmq/topology";

async function main() {
  const args = process.argv.slice(2);
  const queue = args.find((a) => !a.startsWith("--"));
  const dryRun = args.includes("--dry-run");
  const limitIdx = args.indexOf("--limit");
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;

  if (!queue || !(queue in WORK_QUEUES)) {
    console.error(`Usage: redriveDlq <queue> [--dry-run] [--limit N]\nQueues: ${Object.keys(WORK_QUEUES).join(", ")}`);
    process.exit(2);
  }

  await rabbitMQClient.connect();
  const channel: any = await rabbitMQClient.getChannel();
  const source = dlqName(queue);
  const held: any[] = [];
  let moved = 0;

  while (moved + held.length < limit) {
    const msg = await channel.get(source, { noAck: false });
    if (!msg) break;
    const h = msg.properties.headers ?? {};
    const routingKey = String(h["x-original-routing-key"] ?? WORK_QUEUES[queue][0]);
    const failedAt = h["x-failed-at"] ? new Date(Number(h["x-failed-at"])).toISOString() : "?";
    const line = `attempts=${h["x-attempt"] ?? "?"} failedAt=${failedAt} key=${routingKey} error=${h["x-last-error"] ?? "?"}`;

    if (dryRun) {
      console.info(`[dry-run] ${line}`);
      held.push(msg); // returned to the DLQ below
      continue;
    }

    const { ["x-death"]: _death, ...headers } = h;
    await rabbitMQClient.publish(MAIN_EXCHANGE, routingKey, msg.content, {
      headers: { ...headers, "x-attempt": 1, "x-redriven-at": Date.now() },
    });
    channel.ack(msg); // only after the broker confirmed the copy
    moved++;
    console.info(`re-driven: ${line}`);
  }

  for (const msg of held) channel.nack(msg, false, true);
  console.info(dryRun ? `${held.length} message(s) waiting in ${source}` : `moved ${moved} message(s) from ${source} to ${queue}`);
  // Give the broker a moment to process the acks/nacks before exiting.
  await new Promise((r) => setTimeout(r, 500));
  process.exit(0);
}

main().catch((err) => {
  console.error("redriveDlq failed:", err);
  process.exit(1);
});
