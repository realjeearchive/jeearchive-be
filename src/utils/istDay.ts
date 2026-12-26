// India days for the admin's numbers: a day starts at midnight IST.
const DAY_MS = 24 * 3600 * 1000;
const IST_MS = 330 * 60_000;

/** Midnight IST, `back` days before today's. */
export const istDayStart = (now: Date, back = 0) =>
  new Date(Math.floor((now.getTime() + IST_MS) / DAY_MS) * DAY_MS - IST_MS - back * DAY_MS);

/** "2026-12-26": the India date of a moment. */
export const istDate = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
