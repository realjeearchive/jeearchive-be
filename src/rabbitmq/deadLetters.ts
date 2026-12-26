// =================================================================
// rabbitmq/deadLetters.ts
// Jobs that failed every retry wait in <queue>.dlq (plan step 1.3). Read
// them (attempts, when, the last error) and send them back to their queue.
// Used by the admin's Tools page and by `npm run script:redrive-dlq`.
//
// Re-driving keeps the steps a job already finished (x-steps-done), so an
// email that was sent before a later step failed is not sent again.
// =================================================================

import type { Channel, GetMessage } from "amqplib";
import { rabbitMQClient } from "./connection/rabbitmq-connection";
import { dlqName, MAIN_EXCHANGE, WORK_QUEUES } from "./topology";

export const isWorkQueue = (queue: unknown): queue is string => typeof queue === "string" && Object.hasOwn(WORK_QUEUES, queue);

export interface DeadLetter {
  attempts: number | null;
  failedAt: string | null;
  error: string | null;
  routingKey: string;
  /** For emails only: the kind and subject (never the address or text). */
  email: { type: string | null; subject: string | null } | null;
}

function describe(queue: string, msg: GetMessage): DeadLetter {
  const h = msg.properties.headers ?? {};
  let email: DeadLetter["email"] = null;
  if (queue === "email_queue") {
    try {
      const body = JSON.parse(msg.content.toString());
      email = { type: typeof body?.type === "string" ? body.type : null, subject: typeof body?.subject === "string" ? body.subject.slice(0, 120) : null };
    } catch {
      email = { type: null, subject: null };
    }
  }
  return {
    attempts: h["x-attempt"] === undefined ? null : Number(h["x-attempt"]),
    failedAt: h["x-failed-at"] ? new Date(Number(h["x-failed-at"])).toISOString() : null,
    error: h["x-last-error"] ? String(h["x-last-error"]).slice(0, 300) : null,
    routingKey: String(h["x-original-routing-key"] ?? WORK_QUEUES[queue]?.[0] ?? ""),
    email,
  };
}

/** Up to `limit` failed jobs of a queue, oldest first. Nothing is changed. */
export async function listDeadLetters(queue: string, limit = 20): Promise<{ count: number; items: DeadLetter[] }> {
  return rabbitMQClient.withChannel(async (ch: Channel) => {
    const { messageCount } = await ch.checkQueue(dlqName(queue));
    const items: DeadLetter[] = [];
    while (items.length < limit) {
      const msg = await ch.get(dlqName(queue), { noAck: false });
      if (!msg) break;
      items.push(describe(queue, msg));
    }
    // Not acked: closing the channel puts every one back, in order.
    return { count: messageCount, items };
  });
}

/** Sends up to `limit` failed jobs back to their queue for one more try. */
export async function redriveDeadLetters(
  queue: string,
  limit = 500,
  onEach?: (job: DeadLetter) => void,
): Promise<{ moved: number; left: number }> {
  return rabbitMQClient.withChannel(async (ch: Channel) => {
    let moved = 0;
    while (moved < limit) {
      const msg = await ch.get(dlqName(queue), { noAck: false });
      if (!msg) break;
      const job = describe(queue, msg);
      const { ["x-death"]: _death, ...headers } = msg.properties.headers ?? {};
      await rabbitMQClient.publish(MAIN_EXCHANGE, job.routingKey, msg.content, {
        headers: { ...headers, "x-attempt": 1, "x-redriven-at": Date.now() },
      });
      ch.ack(msg); // only after the broker confirmed the copy
      moved++;
      onEach?.(job);
    }
    const { messageCount } = await ch.checkQueue(dlqName(queue));
    return { moved, left: messageCount };
  });
}
