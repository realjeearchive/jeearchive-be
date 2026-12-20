// Rate limiter key (step 2.x / 5.3): one bucket per user, never one shared
// bucket for everybody; Redis trouble lets requests through at once.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ ready: true, calls: [] as any[], reply: [1, 0] as any, fail: null as any }));
vi.mock("../../src/lib/redisManager", () => ({
  default: {
    isReady: () => state.ready,
    getAuthRedis: () => ({
      evalSha: async (_sha: string, args: any) => {
        state.calls.push(args);
        if (state.fail) throw state.fail;
        return state.reply;
      },
      eval: async (_s: string, args: any) => { state.calls.push(args); return state.reply; },
    }),
  },
}));

import { TokenBucket } from "../../src/middlewares/RateLimiters/tokenBucket";

const res = () => {
  const r: any = { headers: {} as Record<string, string> };
  r.setHeader = (k: string, v: string) => { r.headers[k] = v; };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
};
const run = async (req: any) => {
  const r = res();
  let nexted = false;
  await new TokenBucket("update", { burst: 5, everySec: 2 }).limit(req, r, () => { nexted = true; });
  return { r, nexted };
};

beforeEach(() => { state.ready = true; state.calls = []; state.reply = [1, 0]; state.fail = null; });

describe("TokenBucket key", () => {
  it("authMiddleware's string user id", async () => {
    await run({ user: "stu-1", ip: "10.0.0.1" });
    expect(state.calls[0].keys).toEqual(["rl:tb:update:stu-1"]);
  });
  it("two users behind the same proxy IP get different buckets", async () => {
    await run({ user: "stu-1", ip: "10.0.0.1" });
    await run({ user: "stu-2", ip: "10.0.0.1" });
    expect(state.calls.map((c) => c.keys[0])).toEqual(["rl:tb:update:stu-1", "rl:tb:update:stu-2"]);
  });
  it("object user with id; IP only when there is no user", async () => {
    await run({ user: { id: "u-9" }, ip: "1.2.3.4" });
    await run({ ip: "1.2.3.4" });
    expect(state.calls.map((c) => c.keys[0])).toEqual(["rl:tb:update:u-9", "rl:tb:update:1.2.3.4"]);
  });
  it("sends burst, refill per ms and a TTL", async () => {
    await run({ user: "s" });
    const [cap, perMs, , ttl] = state.calls[0].arguments.map(Number);
    expect(cap).toBe(5);
    expect(perMs).toBeCloseTo(1 / 2000);
    expect(ttl).toBe(5 * 2000 + 60_000);
  });
});

describe("TokenBucket answers", () => {
  it("allowed → next()", async () => {
    expect((await run({ user: "s" })).nexted).toBe(true);
  });
  it("empty bucket → 429 with Retry-After", async () => {
    state.reply = [0, 1500];
    const { r, nexted } = await run({ user: "s" });
    expect(nexted).toBe(false);
    expect(r.code).toBe(429);
    expect(r.headers["Retry-After"]).toBe("2");
  });
  it("Redis not connected → allowed at once, no Redis call", async () => {
    state.ready = false;
    const { nexted } = await run({ user: "s" });
    expect(nexted).toBe(true);
    expect(state.calls).toHaveLength(0);
  });
  it("Redis error → allowed (fail open)", async () => {
    state.fail = new Error("boom");
    expect((await run({ user: "s" })).nexted).toBe(true);
  });
});
