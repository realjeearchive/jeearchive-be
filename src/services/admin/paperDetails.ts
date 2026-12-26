// Paper details as the admin sends them, checked and turned into the
// columns the papers table has. No database here.
//
// Papers store the date in four columns: year, month (January…), day
// (Monday…) and date (the day of the month, "17"). The admin sends one
// calendar date (2026-05-17) and these are worked out from it, so they can
// never disagree (ADMIN_PLAN.md §2.2).
import { Day, ExamMode, ExamName, Month, PaperStatus, Session, Shift } from "@prisma/client";
import { badRequest } from "./errors";

export interface PaperDetailsInput {
  exam?: unknown;
  date?: unknown;
  session?: unknown;
  shift?: unknown;
  mode?: unknown;
  totalDuration?: unknown;
}

export interface PaperColumns {
  exam: ExamName;
  year: number;
  month: Month;
  day: Day;
  date: string;
  session: Session;
  shift: Shift;
  mode: ExamMode;
  totalDuration: number;
}

const MONTHS = Object.values(Month);
const DAYS: Day[] = [Day.Sunday, Day.Monday, Day.Tuesday, Day.Wednesday, Day.Thursday, Day.Friday, Day.Saturday];

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw badRequest(`${label} must be one of: ${allowed.join(", ")}.`);
}

/** "2026-05-17" → { year: 2026, month: May, day: Sunday, date: "17" }. */
export function fromCalendarDate(value: unknown): Pick<PaperColumns, "year" | "month" | "day" | "date"> {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!m || !d || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw badRequest("Date must be a real date like 2026-05-17.");
  }
  const year = d.getUTCFullYear();
  if (year < 2000 || year > 2100) throw badRequest("The year must be between 2000 and 2100.");
  return { year, month: MONTHS[d.getUTCMonth()]!, day: DAYS[d.getUTCDay()]!, date: String(d.getUTCDate()) };
}

/** The calendar date back from the stored columns (for the edit form). */
export function toCalendarDate(p: { year: number | null; month: Month; date: string }): string | null {
  const day = Number.parseInt(p.date, 10);
  const month = MONTHS.indexOf(p.month);
  if (!p.year || !Number.isInteger(day) || month < 0) return null;
  return `${p.year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function duration(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 600) throw badRequest("Duration must be whole minutes, 1 to 600.");
  return n;
}

/** All fields, for a new paper. */
export function readNewPaper(input: PaperDetailsInput): PaperColumns {
  return {
    exam: oneOf(input.exam, Object.values(ExamName), "Exam"),
    ...fromCalendarDate(input.date),
    session: oneOf(input.session, Object.values(Session), "Session"),
    shift: oneOf(input.shift, Object.values(Shift), "Shift"),
    mode: input.mode === undefined ? ExamMode.online : oneOf(input.mode, Object.values(ExamMode), "Mode"),
    totalDuration: input.totalDuration === undefined ? 180 : duration(input.totalDuration),
  };
}

/** Only the fields given, for an edit. */
export function readPaperChanges(input: PaperDetailsInput): Partial<PaperColumns> {
  const out: Partial<PaperColumns> = {};
  if (input.exam !== undefined) out.exam = oneOf(input.exam, Object.values(ExamName), "Exam");
  if (input.date !== undefined) Object.assign(out, fromCalendarDate(input.date));
  if (input.session !== undefined) out.session = oneOf(input.session, Object.values(Session), "Session");
  if (input.shift !== undefined) out.shift = oneOf(input.shift, Object.values(Shift), "Shift");
  if (input.mode !== undefined) out.mode = oneOf(input.mode, Object.values(ExamMode), "Mode");
  if (input.totalDuration !== undefined) out.totalDuration = duration(input.totalDuration);
  if (Object.keys(out).length === 0) throw badRequest("Nothing to change.");
  return out;
}

export function readStatus(value: unknown): PaperStatus {
  return oneOf(value, Object.values(PaperStatus), "Status");
}
