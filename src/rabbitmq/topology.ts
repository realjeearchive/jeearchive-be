// =================================================================
// rabbitmq/topology.ts
// Every exchange, queue and binding the app uses, declared once per
// connection (plan step 1.3). Producers and consumers no longer declare
// anything themselves.
//
// Retry flow (no message is dropped any more):
//
//   main_exchange ──RK──► <work queue> ──consumer fails──► publish to
//   retry.<N>s (fanout) ──► queue retry.<N>s (TTL N s, DLX = main_exchange)
//        └── after N s the message is dead-lettered back to main_exchange
//            with its original routing key, so it lands in the same queue.
//
//   After the last retry delay the consumer publishes the message to
//   <work queue>.dlq (via the default exchange). Re-drive with
//   `npm run script:redrive-dlq -- <work queue>`.
//
// Existing work queues are NOT re-declared with new arguments: a queue that
// already exists with different arguments would fail with 406
// PRECONDITION_FAILED and close the channel. Retry and DLQ queues are new,
// so their arguments are safe to set.
// =================================================================

import type { Channel, Connection } from "amqplib";

export const MAIN_EXCHANGE = "main_exchange";

// Delay before attempt 2, 3, 4. A message is tried 1 + RETRY_DELAYS_MS.length
// times before it goes to the dead-letter queue.
export const RETRY_DELAYS_MS = [10_000, 60_000, 300_000];

export const retryExchangeName = (delayMs: number) => `retry.${delayMs / 1000}s`;
export const dlqName = (queue: string) => `${queue}.dlq`;

export const ROUTING_KEYS = {
  updateTestDetails: "UpdateTestDetails.update.it",
  testEvaluation: "TestEvaluation.it",
  submitChapterAttempt: "SubmitChapterAttempt.submit.it",
  updateChapterAttempt: "UpdateChapterAttempt.update.it",
  studentTestAnalytics: "studentAnalytics.update.it",
  streakUpdate: "streak.update",
  streakReset: "streak.reset",
  email: "email.send",
  emailAdding: "emailAdding.send",
} as const;

export const WORK_QUEUES: Record<string, string[]> = {
  updateTestDetails_queue: [ROUTING_KEYS.updateTestDetails],
  testEvalution_queue: [ROUTING_KEYS.testEvaluation],
  submitChapterAttempt_queue: [ROUTING_KEYS.submitChapterAttempt],
  updateChapterAttempt_queue: [ROUTING_KEYS.updateChapterAttempt],
  studentTestAnalytics_queue: [ROUTING_KEYS.studentTestAnalytics],
  streak_update_queue: [ROUTING_KEYS.streakUpdate, ROUTING_KEYS.streakReset],
  email_queue: [ROUTING_KEYS.email],
  emailAdding_queue: [ROUTING_KEYS.emailAdding],
};

// For metrics: every queue worth watching.
export const ALL_QUEUES = [
  ...Object.keys(WORK_QUEUES),
  ...Object.keys(WORK_QUEUES).map(dlqName),
  ...RETRY_DELAYS_MS.map(retryExchangeName),
];

// A queue that may already exist in production: create it only if missing,
// never re-declare it (see the header comment about 406).
async function ensureExistingQueue(connection: Connection, queue: string) {
  const probe: Channel = await (connection as any).createChannel();
  probe.on("error", () => {}); // a 404 closes the probe channel; that's expected
  try {
    await probe.checkQueue(queue);
    await probe.close().catch(() => {});
    return;
  } catch {
    // 404 NOT_FOUND: the probe channel is closed by the broker.
  }
  const create: Channel = await (connection as any).createChannel();
  try {
    await create.assertQueue(queue, { durable: true });
  } finally {
    await create.close().catch(() => {});
  }
}

/** Declares the full topology. Safe to run on every (re)connect. */
export async function assertTopology(connection: Connection, channel: Channel) {
  await channel.assertExchange(MAIN_EXCHANGE, "direct", { durable: true });

  for (const [queue, keys] of Object.entries(WORK_QUEUES)) {
    await ensureExistingQueue(connection, queue);
    for (const key of keys) await channel.bindQueue(queue, MAIN_EXCHANGE, key);
    await channel.assertQueue(dlqName(queue), { durable: true });
  }

  for (const delay of RETRY_DELAYS_MS) {
    const name = retryExchangeName(delay);
    await channel.assertExchange(name, "fanout", { durable: true });
    await channel.assertQueue(name, {
      durable: true,
      arguments: {
        "x-message-ttl": delay,
        "x-dead-letter-exchange": MAIN_EXCHANGE, // keeps the original routing key
      },
    });
    await channel.bindQueue(name, name, "");
  }
}
