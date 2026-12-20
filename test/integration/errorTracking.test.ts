// Error tracking + queue alerts end to end (step 8.3), with the real Sentry
// SDK sending to a local fake Sentry server.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "child_process";
import path from "path";
import { randomUUID } from "crypto";
import amqp from "amqplib";
import { fakeSentry, FakeSentry } from "../helpers/fakeSentry";
import { Proc, start, stop, waitFor } from "../helpers/api";
import { testEnv, TEST_ENV } from "../helpers/env";

let sentry: FakeSentry;
let worker: Proc | undefined;
beforeAll(async () => {
  sentry = await fakeSentry();
});
afterAll(async () => {
  await stop(worker);
  await sentry.close();
});

const texts = (e: any) => [e.message, e.logentry?.message, ...(e.exception?.values ?? []).map((v: any) => v.value), JSON.stringify(e.extra ?? {})].filter(Boolean).join(" | ");

describe("in process", () => {
  it("console.error is reported once per message group, emails scrubbed, no request data", async () => {
    process.env.SENTRY_DSN = sentry.dsn;
    const { initErrorTracking, flushErrorTracking, reportAlert } = await import("../../src/lib/errorTracking");
    initErrorTracking("api");
    for (const id of [randomUUID(), randomUUID(), randomUUID()]) {
      console.error(`Login failed for student ${id} (pat@example.com):`, new Error("bad thing for pat@example.com"));
    }
    reportAlert("dlq:test", "test.dlq has 2 failed message(s).");
    await flushErrorTracking(5000);
    const errors = sentry.events.filter((e) => /Login failed|bad thing/.test(texts(e)));
    expect(errors).toHaveLength(1);
    expect(texts(errors[0])).not.toContain("pat@example.com");
    expect(texts(errors[0])).toContain("[email]");
    expect(errors[0].request).toBeUndefined();
    expect(errors[0].server_name).toBe("api");
    const alert = sentry.events.find((e) => /test\.dlq has 2/.test(texts(e)));
    expect(alert).toMatchObject({ level: "warning", tags: { alert: "dlq:test" } });
  });
});

describe("child processes", () => {
  it("an uncaught exception is reported before the process dies", async () => {
    const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", path.resolve(__dirname, "../helpers/crashScript.ts")], {
      env: testEnv({ SENTRY_DSN: sentry.dsn, TS_NODE_PROJECT: path.resolve(__dirname, "../../tsconfig.json") }),
      stdio: "ignore",
    });
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    expect(code).not.toBe(0);
    const crash = sentry.events.find((e) => /boom: uncaught in test/.test(texts(e)));
    expect(crash).toBeTruthy();
    expect(crash.level).toBe("fatal");
  });

  it("the worker alerts on dead letters and reports job errors once per group", async () => {
    worker = start("worker/index.ts", {
      WORKERS: "eval,watchdog", WORKER_PORT: String(42_500 + Math.floor(Math.random() * 400)),
      SENTRY_DSN: sentry.dsn, QUEUE_ALERT_CHECK_SEC: "1",
    });
    await waitFor("worker consuming", () => /Worker is now listening/.test(worker!.output()), 90_000);

    const conn = await amqp.connect(TEST_ENV.RABBITMQ_CONNECTION);
    const ch = await conn.createChannel();
    await ch.purgeQueue("email_queue.dlq");
    ch.sendToQueue("email_queue.dlq", Buffer.from("{}"), { persistent: true });
    // Two analytics jobs for tests that don't exist: same error group.
    for (let i = 0; i < 2; i++) {
      ch.sendToQueue("testEvalution_queue", Buffer.from(JSON.stringify({ testId: randomUUID(), studentId: "nobody" })), { persistent: true });
    }

    const alert = await waitFor("DLQ alert", () => sentry.events.find((e) => /email_queue\.dlq has 1 failed/.test(texts(e))), 30_000);
    expect(alert.level).toBe("warning");
    expect(alert.server_name).toBe("worker");
    await waitFor("both jobs handled", () => (worker!.output().match(/testStatus .* not found/g) ?? []).length >= 2, 30_000);
    await stop(worker); // flushes on shutdown
    expect(sentry.events.filter((e) => /testStatus .* not found/.test(texts(e)))).toHaveLength(1);

    await ch.purgeQueue("email_queue.dlq");
    await conn.close();
  });
});
