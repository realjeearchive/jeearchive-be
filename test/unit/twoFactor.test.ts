// The admin's 2-step code helpers and the audit log's secret filter.
import { describe, expect, it } from "vitest";
import { Secret, TOTP } from "otpauth";
import { keyFrom, matchingStep, normaliseCode, seal, unseal, TwoFactorNotConfigured } from "../../src/utils/totp";
import { withoutSecrets } from "../../src/utils/auditDetails";

const HEX_KEY = "11".repeat(32);

describe("ADMIN_2FA_KEY", () => {
  it("takes 64 hex characters or base64 of 32 bytes", () => {
    expect(keyFrom(HEX_KEY)).toHaveLength(32);
    expect(keyFrom(Buffer.alloc(32, 7).toString("base64"))).toHaveLength(32);
  });
  it("missing → a clear 'not set up' error; wrong size → refused", () => {
    expect(() => keyFrom(undefined)).toThrow(TwoFactorNotConfigured);
    expect(() => keyFrom("short")).toThrow(/32 bytes/);
  });
});

describe("secrets are encrypted at rest", () => {
  const key = keyFrom(HEX_KEY);
  it("round-trips, and never stores the plain secret", () => {
    const sealed = seal("JBSWY3DPEHPK3PXP", key);
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(unseal(sealed, key)).toBe("JBSWY3DPEHPK3PXP");
  });
  it("two seals of the same secret differ (random IV)", () => {
    expect(seal("A", key)).not.toBe(seal("A", key));
  });
  it("a changed byte or another key is refused", () => {
    const sealed = seal("JBSWY3DPEHPK3PXP", key);
    const raw = Buffer.from(sealed.slice(3), "base64");
    raw[raw.length - 1] ^= 1;
    expect(() => unseal(`v1:${raw.toString("base64")}`, key)).toThrow();
    expect(() => unseal(sealed, keyFrom("22".repeat(32)))).toThrow();
  });
});

describe("codes", () => {
  it("6 digits, spaces allowed; anything else is no code", () => {
    expect(normaliseCode("123 456")).toBe("123456");
    expect(normaliseCode(123456)).toBe("123456");
    expect(normaliseCode("12345")).toBeNull();
    expect(normaliseCode("abcdef")).toBeNull();
    expect(normaliseCode(undefined)).toBeNull();
  });

  const base32 = new Secret({ size: 20 }).base32;
  const at = (ms: number) => new TOTP({ secret: Secret.fromBase32(base32), digits: 6, period: 30 }).generate({ timestamp: ms });
  const now = 1_798_300_000_000;
  const step = Math.floor(now / 30_000);

  it("the current code matches its 30-second step", () => {
    expect(matchingStep(base32, at(now), now)).toBe(step);
  });
  it("the previous and next codes are accepted (clock drift), older ones are not", () => {
    expect(matchingStep(base32, at(now - 30_000), now)).toBe(step - 1);
    expect(matchingStep(base32, at(now + 30_000), now)).toBe(step + 1);
    expect(matchingStep(base32, at(now - 120_000), now)).toBeNull();
  });
  it("a wrong code doesn't match", () => {
    const wrong = String((Number(at(now)) + 1) % 1_000_000).padStart(6, "0");
    expect(matchingStep(base32, wrong, now)).toBeNull();
  });
});

describe("audit log details", () => {
  it("hides passwords, codes, tokens and keys at any depth", () => {
    expect(
      withoutSecrets({ email: "a@b.c", password: "x", code: "123456", nested: { accessToken: "t", ok: 1 }, list: [{ secret: "s" }] }),
    ).toEqual({ email: "a@b.c", password: "[hidden]", code: "[hidden]", nested: { accessToken: "[hidden]", ok: 1 }, list: [{ secret: "[hidden]" }] });
  });

  it("keeps dates (as ISO text), not {}", () => {
    expect(withoutSecrets({ startTime: new Date("2026-12-26T10:00:00Z"), endTime: null, bad: new Date("x") })).toEqual({
      startTime: "2026-12-26T10:00:00.000Z", endTime: null, bad: null,
    });
  });
});
