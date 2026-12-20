// =================================================================
// rabbitmq/consumerRunner.ts
// One consume loop for every queue (plan step 1.3).
//
// Before: each consumer did `nack(msg, false, false)` on any error, which
// deleted the message: one DB hiccup = lost autosave / lost submit.
// Now: a failed message is re-published to a delay queue and tried again
// (10 s, 60 s, 5 min). After that it goes to <queue>.dlq, where it waits
// for `npm run script:redrive-dlq`. Nothing is dropped silently.
//
// Delivery is "at least once", so handlers must be safe to run twice.
// `ctx.step()` helps with multi-step handlers: a step that succeeded is
// remembered in the message headers and skipped on the next attempt
// (e.g. don't send the same email twice because the DB write after it failed).
// =================================================================

import type { Channel, ConsumeMessage } from "amqplib";
import { metrics } from "../lib/metrics";
import { dlqName, retryExchangeName, RETRY_DELAYS_MS } from "./topology";
import { track } from "../lib/inFlight";

/** Throw this for messages that can never succeed: they skip retries. */
export class PermanentError extends Error {}

export interface JobContext {
  /** 1 on first delivery, 2 on the first retry, ... */
  attempt: number;
  /** When the producer published the message (ms), if known. */
  publishedAt?: number;
  routingKey: string;
  /** Runs `fn` unless it already succeeded on an earlier attempt. */
  step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined>;
}

export interface ConsumerOptions<T> {
  name: string;
  queue: string;
  handler: (data: T, ctx: JobContext) => Promise<void>;
  prefetch?: number;
}

// Minimal view of rabbitMQClient (avoids a circular import).
export interface MqClient {
  getChannel(): Promise<Channel>;
  publish(exchange: string, routingKey: string, body: unknown, options?: { headers?: Record<string, unknown> }): Promise<void>;
  onReconnect?(listener: () => Promise<void>): void;
  forceReconnect?(): void;
}

const errorText = (err: unknown) => String((err as any)?.message ?? err).slice(0, 500);

// Live subscriptions, so shutdown can cancel them (step 6.2).
const subscriptions = new Map<string, { channel: Channel; consumerTag: string }>();
let stopping = false;

/**
 * Graceful shutdown: stop taking new messages. Messages already received
 * keep running (see lib/inFlight waitForIdle); unacked ones go back to the
 * queue when the channel closes.
 */
export async function stopConsumers(): Promise<void> {
  stopping = true;
  const subs = [...subscriptions.entries()];
  subscriptions.clear();
  await Promise.all(
    subs.map(async ([name, { channel, consumerTag }]) => {
      try {
        await channel.cancel(consumerTag);
        console.info(`[${name}] stopped consuming`);
      } catch (err) {
        console.error(`[${name}] cancel failed (channel closed?):`, errorText(err));
      }
    }),
  );
}

export async function startConsumer<T = any>(mq: MqClient, opts: ConsumerOptions<T>): Promise<void> {
  const start = async () => {
    if (stopping) return;
    const channel = await mq.getChannel();
    await channel.prefetch(opts.prefetch ?? 1);
    const { consumerTag } = await channel.consume(opts.queue, (msg) => {
      if (!msg) {
        console.warn(`[${opts.name}] Consumer cancelled by RabbitMQ. Triggering reconnect...`);
        mq.forceReconnect?.();
        return;
      }
      track(handleMessage(mq, channel, msg, opts)).catch((err) =>
        console.error(`[${opts.name}] message handling crashed:`, errorText(err)),
      );
    });
    subscriptions.set(opts.name, { channel, consumerTag });
    console.info(`[${opts.name}] consuming ${opts.queue}`);
  };
  // Re-subscribe on the new channel after a reconnect. The topology is
  // re-declared by rabbitMQClient.connect() before listeners run.
  mq.onReconnect?.(start);
  await start();
}

async function handleMessage<T>(mq: MqClient, channel: Channel, msg: ConsumeMessage, opts: ConsumerOptions<T>) {
  const headers: Record<string, any> = { ...(msg.properties.headers ?? {}) };
  const attempt = Number(headers["x-attempt"] ?? 1);
  const done = new Set<string>(
    String(headers["x-steps-done"] ?? "")
      .split(",")
      .filter(Boolean),
  );
  const routingKey = String(headers["x-original-routing-key"] ?? msg.fields.routingKey);

  const ctx: JobContext = {
    attempt,
    publishedAt: headers["x-published-at"] ? Number(headers["x-published-at"]) : undefined,
    routingKey,
    async step(name, fn) {
      if (done.has(name)) {
        console.info(`[${opts.name}] step "${name}" already done on an earlier attempt, skipping`);
        return undefined;
      }
      const result = await fn();
      done.add(name);
      return result;
    },
  };

  let failure: unknown = null;
  let permanent = false;
  try {
    let data: T;
    try {
      data = JSON.parse(msg.content.toString());
    } catch {
      throw new PermanentError("Message body is not valid JSON");
    }
    await opts.handler(data, ctx);
  } catch (err) {
    failure = err;
    permanent = err instanceof PermanentError;
  }

  if (!failure) {
    safeAck(channel, msg);
    return;
  }

  const nextHeaders = {
    ...headers,
    "x-original-routing-key": routingKey,
    "x-steps-done": [...done].join(","),
    "x-last-error": errorText(failure),
    "x-failed-at": Date.now(),
  };

  try {
    if (!permanent && attempt <= RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[attempt - 1];
      console.error(
        `[${opts.name}] attempt ${attempt} failed, retrying in ${delay / 1000}s: ${errorText(failure)}`,
      );
      await mq.publish(retryExchangeName(delay), routingKey, msg.content, {
        headers: { ...nextHeaders, "x-attempt": attempt + 1 },
      });
      metrics.inc(`mq.retry.${opts.queue}`);
    } else {
      console.error(
        `[${opts.name}] giving up after ${attempt} attempt(s), moving to ${dlqName(opts.queue)}: ${errorText(failure)}`,
      );
      // Default exchange ("") routes straight to the queue named by the key.
      await mq.publish("", dlqName(opts.queue), msg.content, {
        headers: { ...nextHeaders, "x-attempt": attempt },
      });
      metrics.inc(`mq.dlq.${opts.queue}`);
    }
    // The copy is safely stored (publisher confirm), so drop the original.
    safeAck(channel, msg);
  } catch (publishErr) {
    // Couldn't park the message: hand it back to RabbitMQ instead of losing it.
    console.error(`[${opts.name}] could not re-publish failed message, requeueing:`, errorText(publishErr));
    metrics.inc(`mq.requeue.${opts.queue}`);
    setTimeout(() => safeNack(channel, msg), 5_000);
  }
}

function safeAck(channel: Channel, msg: ConsumeMessage) {
  try {
    channel.ack(msg);
  } catch (err) {
    // Channel already closed: RabbitMQ will redeliver the message.
    console.error("ack failed (channel closed?):", errorText(err));
  }
}

function safeNack(channel: Channel, msg: ConsumeMessage) {
  try {
    channel.nack(msg, false, true);
  } catch (err) {
    console.error("nack failed (channel closed?):", errorText(err));
  }
}
