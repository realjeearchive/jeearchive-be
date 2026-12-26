import { describe, expect, it } from "vitest";
import { phoneCandidates } from "../../src/utils/phoneSearch";
import { istDate, istDayStart } from "../../src/utils/istDay";

describe("phone search", () => {
  it("reads a number typed in any common way", () => {
    expect(phoneCandidates("9876543210")).toEqual([9876543210n]);
    expect(phoneCandidates("+91 98765 43210")).toEqual([919876543210n, 9876543210n]);
    expect(phoneCandidates("098765-43210")).toEqual([9876543210n]);
  });
  it("leaves names, emails and short numbers alone", () => {
    expect(phoneCandidates("asha")).toEqual([]);
    expect(phoneCandidates("asha@x.in")).toEqual([]);
    expect(phoneCandidates("12345")).toEqual([]);
    expect(phoneCandidates("1234567890123456")).toEqual([]);
  });
});

describe("India days", () => {
  it("a day starts at midnight IST (18:30 UTC the day before)", () => {
    expect(istDayStart(new Date("2026-12-26T10:00:00Z")).toISOString()).toBe("2026-12-25T18:30:00.000Z");
    expect(istDayStart(new Date("2026-12-26T19:00:00Z")).toISOString()).toBe("2026-12-26T18:30:00.000Z");
    expect(istDayStart(new Date("2026-12-26T10:00:00Z"), 6).toISOString()).toBe("2026-12-19T18:30:00.000Z");
  });
  it("names the India date of a moment", () => {
    expect(istDate(new Date("2026-12-26T18:29:00Z"))).toBe("2026-12-26");
    expect(istDate(new Date("2026-12-26T18:30:00Z"))).toBe("2026-12-27");
  });
});
