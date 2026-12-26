// Admin panel phase 4 over HTTP: the system status, failed background jobs
// (list and retry, what `script:redrive-dlq` did), clearing a cache, and
// reading the audit log (filters; reads are not recorded).
import amqp from "amqplib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { questionRedisclient, stateRedis } from "../../src/lib/redis";
import { countEmail } from "../../src/services/emailCounter";
import { generateAccessToken } from "../../src/utils/jwtToken";
import { accessToken, start, stop, waitFor, type Proc } from "../helpers/api";
import { TEST_ENV } from "../helpers/env";
import { seedPaper, seedStudent, tag } from "../helpers/seed";

const db: any = database;
const API_PORT = 46_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${API_PORT}`;
let api: Proc | undefined;
let admin: string;
let devId: string;
let devEmail: string;

beforeAll(async () => {
  api = start("server.ts", { PORT: String(API_PORT) });
  await waitFor("api health", async () => (await fetch(`${BASE}/health`).catch(() => null))?.status === 200, 90_000);
  for (const c of [stateRedis, questionRedisclient]) if (!c.isReady) await waitFor("redis", () => c.isReady, 20_000);
}, 120_000);
beforeEach(async () => {
  const t = tag();
  devEmail = `dev-${t}@example.test`;
  const dev = await db.user.create({ data: { id: `d-${t}`, name: `Dev ${t}`, email: devEmail, password: "x", is_verified: true, type: "Developer" } });
  devId = dev.id;
  admin = generateAccessToken({ id: dev.id, email: dev.email, name: dev.name, type: "Developer", mfa: true } as any);
});
afterAll(async () => {
  await stop(api);
  await database.$disconnect();
});

async function call(method: string, path: string, body?: unknown, token = admin) {
  const res = await fetch(`${BASE}/api/admin${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, message: json?.message as string, data: json?.data };
}
const audited = (action: string, target: string | null) =>
  waitFor(`audit ${action}`, async () => (await db.adminAudit.findFirst({ where: { userId: devId, action, target } })) ?? undefined, 10_000);

describe("system status", () => {
  it("every service, emails sent today against the limit, and each job type", async () => {
    const before = (await call("GET", "/system")).data.email.sent;
    await countEmail("sent");
    const { status, data } = await call("GET", "/system");
    expect(status).toBe(200);
    const byId = Object.fromEntries(data.checks.map((c: any) => [c.id, c]));
    expect(byId.database.state).toBe("ok");
    expect(byId["redis-state"].state).not.toBe("down");
    expect(byId["redis-questions"].state).not.toBe("down");
    expect(byId.queue.state).not.toBe("down");
    expect(Object.keys(byId)).toEqual(["database", "redis-state", "redis-questions", "queue", "worker"]);
    expect(data.email.sent).toBe(before + 1);
    expect(typeof data.email.capacity).toBe("number");
    expect(data.queues.map((q: any) => q.name)).toContain("email_queue");
    expect(data.queues.find((q: any) => q.name === "email_queue")).toMatchObject({ label: "Emails" });
    // Nothing secret: no connection strings.
    expect(JSON.stringify(data)).not.toMatch(/amqps?:\/\/|rediss?:\/\/|mysql:\/\/|@[\w.-]+:\d+/i);
  });

  it("is for admins only", async () => {
    const s = await seedStudent(db, tag());
    expect((await call("GET", "/system", undefined, accessToken(s.userId, s.studentId))).status).toBe(403);
    expect((await call("GET", "/audit", undefined, accessToken(s.userId, s.studentId))).status).toBe(403);
  });
});

describe("failed jobs", () => {
  it("lists why they failed, then sends them back once (audited)", async () => {
    const queue = "emailAdding_queue";
    const conn = await amqp.connect(TEST_ENV.RABBITMQ_CONNECTION);
    const ch = await conn.createChannel();
    try {
      const t = tag();
      const email = `dlq-${t}@example.test`;
      ch.sendToQueue(`${queue}.dlq`, Buffer.from(JSON.stringify(email)), {
        persistent: true,
        headers: { "x-attempt": 4, "x-failed-at": Date.now(), "x-last-error": `boom ${t}`, "x-original-routing-key": "emailAdding.send", "x-steps-done": [] },
      });

      const listed = await waitFor("failed job listed", async () => {
        const r = await call("GET", `/system/queues/${queue}/failed`);
        return r.data?.items?.some((i: any) => i.error === `boom ${t}`) ? r : undefined;
      }, 10_000);
      expect(listed.status).toBe(200);
      expect(listed.data.label).toBe("Mailing list");
      expect(listed.data.items.find((i: any) => i.error === `boom ${t}`)).toMatchObject({ attempts: 4, routingKey: "emailAdding.send" });
      // Listing changes nothing.
      expect((await call("GET", `/system/queues/${queue}/failed`)).data.count).toBeGreaterThanOrEqual(1);
      expect((await call("GET", "/system")).data.queues.find((q: any) => q.name === queue).failed).toBeGreaterThanOrEqual(1);

      const retried = await call("POST", `/system/queues/${queue}/retry`);
      expect(retried.status).toBe(200);
      expect(retried.data.moved).toBeGreaterThanOrEqual(1);
      expect(retried.data.left).toBe(0);
      expect((await call("GET", `/system/queues/${queue}/failed`)).data.items).toEqual([]);
      const row = await audited(`POST /api/admin/system/queues/:queue/retry`, queue);
      expect(row.details).toMatchObject({ moved: retried.data.moved, left: 0 });

      // Back in its queue for one more try, as attempt 1, with its steps kept.
      const back = await waitFor("job back in its queue", async () => {
        for (;;) {
          const m = await ch.get(queue, { noAck: false });
          if (!m) return undefined;
          ch.ack(m);
          if (JSON.parse(m.content.toString()) === email) return m;
        }
      }, 10_000);
      expect(back.properties.headers?.["x-attempt"]).toBe(1);
      expect(back.properties.headers?.["x-redriven-at"]).toBeTruthy();
      expect(back.properties.headers?.["x-steps-done"]).toEqual([]);
    } finally {
      await conn.close();
    }
  });

  it("unknown job types are 404", async () => {
    expect((await call("GET", "/system/queues/nope/failed")).status).toBe(404);
    expect((await call("POST", "/system/queues/__proto__/retry")).status).toBe(404);
  });
});

describe("clearing a cache", () => {
  it("a paper's cached copies, or every list; an unknown paper is 404", async () => {
    const { paperId } = await seedPaper(db, tag(), 1);
    const paper = { id: paperId };
    await questionRedisclient.set(`PaperData:${paper.id}`, "x", { EX: 600 });
    await questionRedisclient.set(`PaperData:${paper.id}:student`, "x", { EX: 600 });
    const r = await call("POST", "/system/clear-cache", { paperId: paper.id });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ cleared: "paper", paperId: paper.id });
    expect(await questionRedisclient.exists([`PaperData:${paper.id}`, `PaperData:${paper.id}:student`])).toBe(0);
    expect((await audited("POST /api/admin/system/clear-cache", paper.id)).details).toEqual({ cleared: "paper" });

    await questionRedisclient.set("ExamList", "x", { EX: 600 });
    expect((await call("POST", "/system/clear-cache", {})).data).toEqual({ cleared: "lists", paperId: null });
    expect(await questionRedisclient.exists("ExamList")).toBe(0);

    expect((await call("POST", "/system/clear-cache", { paperId: "nope" })).status).toBe(404);
    expect((await call("POST", "/system/clear-cache", { paperId: 5 })).status).toBe(400);
  });
});

describe("audit log", () => {
  it("newest first, by person, kind and failed only; reading it is not recorded", async () => {
    await call("POST", "/system/clear-cache", {});
    await call("POST", "/system/clear-cache", { paperId: "nope" }); // 404, still recorded
    await waitFor("both recorded", async () => (await db.adminAudit.count({ where: { userId: devId } })) >= 2 || undefined, 10_000);

    const mine = await call("GET", `/audit?who=${devId}`);
    expect(mine.status).toBe(200);
    expect(mine.data.total).toBe(2);
    expect(mine.data.entries.map((e: any) => e.status)).toEqual([404, 200]);
    expect(mine.data.entries[0]).toMatchObject({ action: "POST /api/admin/system/clear-cache", target: "nope", who: { id: devId, email: devEmail } });
    expect(mine.data.people.map((p: any) => p.id)).toContain(devId);
    expect(mine.data.pageSize).toBe(50);

    expect((await call("GET", `/audit?who=${devId}&failed=1`)).data.entries.map((e: any) => e.status)).toEqual([404]);
    expect((await call("GET", `/audit?who=${devId}&type=tools`)).data.total).toBe(2);
    expect((await call("GET", `/audit?who=${devId}&type=papers`)).data.total).toBe(0);
    // An unknown kind is ignored, not an error.
    expect((await call("GET", `/audit?who=${devId}&type=zzz`)).data.total).toBe(2);
    // The reads above wrote nothing.
    expect(await db.adminAudit.count({ where: { userId: devId } })).toBe(2);
  });
});
