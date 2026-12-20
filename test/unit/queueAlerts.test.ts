// Queue alerts (step 8.3): dead letters at once; backlog and "no consumer"
// only after 5 minutes; at most once an hour while it lasts.
import { describe, expect, it } from "vitest";
import { evaluateQueues, newAlertState } from "../../src/lib/queueAlerts";

const MIN = 60_000;
const opts = { depth: 100, forMs: 5 * MIN };
const q = (messages: number, consumers = 1) => ({ messages, consumers });

describe("evaluateQueues", () => {
  it("dead letters: alert at once, not again within the hour, again when more arrive", () => {
    const s = newAlertState();
    expect(evaluateQueues({ "email_queue.dlq": q(2, 0) }, 0, s, opts).map((a) => a.key)).toEqual(["dlq:email_queue.dlq"]);
    expect(evaluateQueues({ "email_queue.dlq": q(2, 0) }, 10 * MIN, s, opts)).toEqual([]);
    expect(evaluateQueues({ "email_queue.dlq": q(3, 0) }, 11 * MIN, s, opts)).toHaveLength(1);
    expect(evaluateQueues({ "email_queue.dlq": q(3, 0) }, 72 * MIN, s, opts)).toHaveLength(1); // hourly reminder
  });

  it("backlog: only after 5 minutes above the limit", () => {
    const s = newAlertState();
    expect(evaluateQueues({ testEvalution_queue: q(150) }, 0, s, opts)).toEqual([]);
    expect(evaluateQueues({ testEvalution_queue: q(180) }, 4 * MIN, s, opts)).toEqual([]);
    const a = evaluateQueues({ testEvalution_queue: q(200) }, 5 * MIN, s, opts);
    expect(a.map((x) => x.key)).toEqual(["depth:testEvalution_queue"]);
    expect(a[0].message).toMatch(/now 200/);
    expect(evaluateQueues({ testEvalution_queue: q(250) }, 6 * MIN, s, opts)).toEqual([]); // once an hour
  });

  it("a dip below the limit starts the 5 minutes over", () => {
    const s = newAlertState();
    evaluateQueues({ updateTestDetails_queue: q(150) }, 0, s, opts);
    evaluateQueues({ updateTestDetails_queue: q(20) }, 3 * MIN, s, opts);
    expect(evaluateQueues({ updateTestDetails_queue: q(150) }, 6 * MIN, s, opts)).toEqual([]);
    expect(evaluateQueues({ updateTestDetails_queue: q(150) }, 11 * MIN, s, opts)).toHaveLength(1);
  });

  it("messages but no consumer for 5 minutes: worker down", () => {
    const s = newAlertState();
    expect(evaluateQueues({ email_queue: q(3, 0) }, 0, s, opts)).toEqual([]);
    expect(evaluateQueues({ email_queue: q(3, 0) }, 5 * MIN, s, opts).map((a) => a.key)).toEqual(["noconsumer:email_queue"]);
  });

  it("ignores delay queues, missing queues and quiet queues", () => {
    const s = newAlertState();
    const stats = { "retry.300s": q(500, 0), email_queue: "missing", streak_update_queue: q(0, 0), "streak_update_queue.dlq": q(0, 0) };
    for (const t of [0, 10 * MIN, 20 * MIN]) expect(evaluateQueues(stats, t, s, opts)).toEqual([]);
  });

  it("a cleared alert can fire again later", () => {
    const s = newAlertState();
    expect(evaluateQueues({ "x.dlq": q(1, 0) }, 0, s, opts)).toHaveLength(1);
    expect(evaluateQueues({ "x.dlq": q(0, 0) }, MIN, s, opts)).toEqual([]);
    expect(evaluateQueues({ "x.dlq": q(1, 0) }, 2 * MIN, s, opts)).toHaveLength(1);
  });
});
