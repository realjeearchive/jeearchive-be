import { describe, expect, it } from "vitest";
import { bannerForStudents, bannerState } from "../../src/utils/bannerWindow";

const now = new Date("2027-01-10T10:00:00Z");
const b = (isbanner: boolean, start: string, end: string) => ({ id: "b1", reason: "x", isbanner, startTime: new Date(start), endTime: new Date(end) });

describe("bannerState", () => {
  it("is off when switched off, whatever the times", () => {
    expect(bannerState(b(false, "2027-01-10T09:00:00Z", "2027-01-10T11:00:00Z"), now)).toBe("off");
  });
  it("is scheduled before the start, live inside, ended after the end", () => {
    expect(bannerState(b(true, "2027-01-10T10:30:00Z", "2027-01-10T11:00:00Z"), now)).toBe("scheduled");
    expect(bannerState(b(true, "2027-01-10T10:00:00Z", "2027-01-10T10:00:00Z"), now)).toBe("live");
    expect(bannerState(b(true, "2027-01-10T09:00:00Z", "2027-01-10T11:00:00Z"), now)).toBe("live");
    expect(bannerState(b(true, "2027-01-10T08:00:00Z", "2027-01-10T09:59:59Z"), now)).toBe("ended");
  });
});

describe("bannerForStudents", () => {
  it("keeps a live banner as it is", () => {
    const live = b(true, "2027-01-10T09:00:00Z", "2027-01-10T11:00:00Z");
    expect(bannerForStudents(live, now)).toBe(live);
  });
  it("switches it off outside its window, keeping the rest", () => {
    expect(bannerForStudents(b(true, "2027-01-10T11:00:00Z", "2027-01-10T12:00:00Z"), now)).toMatchObject({ id: "b1", isbanner: false });
    expect(bannerForStudents(b(true, "2027-01-09T09:00:00Z", "2027-01-09T11:00:00Z"), now)).toMatchObject({ isbanner: false });
  });
  it("passes no banner through", () => {
    expect(bannerForStudents(undefined, now)).toBeUndefined();
  });
});
