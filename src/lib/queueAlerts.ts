// Plan step 8.3: alerts on the RabbitMQ queues, checked every minute by the
// worker's watchdog job (rabbitMQClient.queueStats()).
//   - a dead-letter queue (*.dlq) has messages: jobs failed every retry;
//   - a work queue has more than QUEUE_ALERT_DEPTH (100) messages for
//     QUEUE_ALERT_MINUTES (5) in a row: the worker can't keep up;
//   - a work queue has messages and no consumer for QUEUE_ALERT_MINUTES:
//     the worker is down.
// Each alert repeats at most once an hour while it lasts (a DLQ alert also
// repeats as soon as more messages arrive). See errorTracking.reportAlert.
export type QueueStats = Record<string, { messages: number; consumers: number } | unknown>;

export interface Alert {
  key: string;
  message: string;
}

export interface AlertState {
  since: Map<string, number>; // condition key → first time seen
  lastAlert: Map<string, { at: number; count: number }>;
}

export const newAlertState = (): AlertState => ({ since: new Map(), lastAlert: new Map() });

const REPEAT_MS = 3_600_000;

export function evaluateQueues(
  stats: QueueStats,
  now: number,
  state: AlertState,
  opts = {
    depth: Number(process.env.QUEUE_ALERT_DEPTH ?? 100),
    forMs: Number(process.env.QUEUE_ALERT_MINUTES ?? 5) * 60_000,
  },
): Alert[] {
  const alerts: Alert[] = [];
  const active = new Set<string>();

  const sustained = (key: string) => {
    active.add(key);
    if (!state.since.has(key)) state.since.set(key, now);
    return now - state.since.get(key)! >= opts.forMs;
  };
  const fire = (key: string, message: string, count: number, repeatOnGrowth = false) => {
    const last = state.lastAlert.get(key);
    if (last && now - last.at < REPEAT_MS && !(repeatOnGrowth && count > last.count)) return;
    state.lastAlert.set(key, { at: now, count });
    alerts.push({ key, message });
  };

  for (const [queue, raw] of Object.entries(stats)) {
    if (!raw || typeof raw !== "object" || !("messages" in raw)) continue;
    const { messages, consumers } = raw as { messages: number; consumers: number };
    if (queue.startsWith("retry.")) continue; // delay queues: messages wait there by design

    if (queue.endsWith(".dlq")) {
      const key = `dlq:${queue}`;
      if (messages > 0) {
        active.add(key);
        fire(key, `${queue} has ${messages} failed message(s). Inspect, then npm run script:redrive-dlq.`, messages, true);
      }
      continue;
    }
    if (messages > opts.depth && sustained(`depth:${queue}`)) {
      fire(`depth:${queue}`, `${queue} has had more than ${opts.depth} messages for ${Math.round(opts.forMs / 60_000)} min (now ${messages}).`, messages);
    }
    if (messages > 0 && consumers === 0 && sustained(`noconsumer:${queue}`)) {
      fire(`noconsumer:${queue}`, `${queue} has ${messages} message(s) and no consumer for ${Math.round(opts.forMs / 60_000)} min: is the worker running?`, messages);
    }
  }

  // Conditions that cleared start over (and may alert again later).
  for (const key of [...state.since.keys()]) if (!active.has(key)) state.since.delete(key);
  for (const key of [...state.lastAlert.keys()]) if (!active.has(key)) state.lastAlert.delete(key);
  return alerts;
}
