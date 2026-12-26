// =================================================================
// utils/bannerWindow.ts
// When the site banner shows. The student site shows it whenever
// `isbanner` is true: it ignored startTime, and after endTime its
// countdown stayed at "00m 00s". Now GET /banner/get answers
// isbanner = false outside [startTime, endTime], so a banner can be
// scheduled and ends by itself, with no change to the student site.
// =================================================================

export type BannerState = "off" | "scheduled" | "live" | "ended";

interface BannerTimes {
  isbanner: boolean;
  startTime: Date;
  endTime: Date;
}

export function bannerState(b: BannerTimes, now: Date = new Date()): BannerState {
  if (!b.isbanner) return "off";
  if (now < b.startTime) return "scheduled";
  if (now > b.endTime) return "ended";
  return "live";
}

/** The banner as students should get it: switched off outside its window. */
export function bannerForStudents<T extends BannerTimes>(b: T | undefined, now: Date = new Date()): T | undefined {
  if (!b) return b;
  return bannerState(b, now) === "live" ? b : { ...b, isbanner: false };
}
