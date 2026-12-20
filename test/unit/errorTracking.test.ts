// Error tracking (step 8.3): off without SENTRY_DSN; grouping and limits.
import { describe, expect, it } from "vitest";
import { errorTrackingEnabled, fingerprint, initErrorTracking, shouldSend } from "../../src/lib/errorTracking";

describe("without SENTRY_DSN", () => {
  it("loads nothing and changes nothing", () => {
    delete process.env.SENTRY_DSN;
    const before = console.error;
    initErrorTracking("api");
    expect(errorTrackingEnabled()).toBe(false);
    expect(console.error).toBe(before);
    expect(Object.keys(require.cache).some((k) => k.includes("@sentry"))).toBe(false);
  });
});

describe("grouping", () => {
  it("ids, numbers and emails don't split a message into many issues", () => {
    expect(fingerprint("[TestSync] testStatus 0b6f2a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b not found")).toBe(
      fingerprint("[TestSync] testStatus 9f8e7d6c-5b4a-4321-8fed-cba987654321 not found"),
    );
    expect(fingerprint("send to a.b@example.com failed after 3 tries")).toBe("send to [email] failed after <n> tries");
  });
  it("same message at most once per window; at most 100 per hour", () => {
    const t = 1_000_000_000;
    expect(shouldSend("k1", t)).toBe(true);
    expect(shouldSend("k1", t + 60_000)).toBe(false);
    expect(shouldSend("k1", t + 600_000)).toBe(true);
    let sent = 0;
    for (let i = 0; i < 200; i++) if (shouldSend(`m${i}`, t + 600_001)) sent++;
    expect(sent).toBe(98); // 100 per hour, 2 already used
  });
});
