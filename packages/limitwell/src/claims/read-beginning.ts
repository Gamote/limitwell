import { UsualDay } from "../limits/calendar.js";
import { DAY_MS } from "../limits/duration.js";
import type { LimitSettings } from "../limits/limit.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { Report } from "./read-sizes.js";

/** Only a day, or a moment as JSON writes a `Date`. Without its offset a moment would be another day on another server. */
const DAY_OR_MOMENT = /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/;
/** A `Date` made from seconds is a day in the first months of 1970, and one made from `null` is its first day. */
const EARLIEST = Date.UTC(1971, 0, 1);
/** A `Date` made from microseconds is a day in the year 57971. */
const LATEST = Date.UTC(9999, 11, 31);

/** Where the periods of a quota begin for this caller, as its calendar says it. When it can't be used, that is reported. */
export function readBeginning(
  { begins, calendar }: LimitSettings,
  who: unknown,
  isNamed: boolean,
  report: Report,
): string | undefined {
  if (begins === undefined || calendar === undefined || !isNamed) return undefined;
  const tell = (what: string, advice = "", error?: unknown) => {
    const message = `${what}, so this quota begins${UsualDay[calendar.every]}${advice}`;
    report({ content: { code: NoticeCode.BEGINS_UNUSABLE, message }, error });
  };
  try {
    const date = begins(who);
    const isText = isWritten(date);
    const moment = isText ? Date.parse(date) : date instanceof Date ? date.getTime() : NaN;
    // Without a time it is that day in every time zone, and nobody writes a wrong one by mistake.
    if (isText && !date.includes("T")) return calendar.beginningOn(moment / DAY_MS);
    if (moment >= EARLIEST && moment <= LATEST) return calendar.beginningOn(calendar.dayAt(moment));
    const from1970 = moment >= 0 && moment < EARLIEST;
    tell(
      `begins came out as ${Number.isNaN(moment) ? describeDate(date) : dayInUtc(moment)}`,
      from1970
        ? ". It was made from seconds, which have to be multiplied by 1000, or from an empty field"
        : '. Write a Date, or a day such as "2026-01-31"',
    );
  } catch (error) {
    tell("the function for begins threw", "", error);
  }
  return undefined;
}

/** Is this a text with a day that exists? Node takes February 30 for March 2. */
function isWritten(date: unknown): date is string {
  if (typeof date !== "string" || !DAY_OR_MOMENT.test(date)) return false;
  const day = date.slice(0, "2026-01-31".length);
  return new Date(day).getUTCDate() === Number(day.slice("2026-01-".length));
}

const describeDate = (date: unknown) => (date instanceof Date ? "an invalid Date" : describe(date));

/** A year before 0 or after 9999 has more digits, and a sign. */
const dayInUtc = (moment: number) => new Date(moment).toISOString().split("T", 1)[0];
