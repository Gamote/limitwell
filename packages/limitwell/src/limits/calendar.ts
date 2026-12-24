import { Every } from "./choices.js";
import { DAY_MS } from "./duration.js";

/** When the period before this one began, this one, the next one, and when that ends, in milliseconds since 1970. */
export type Periods = readonly [before: number, now: number, next: number, end: number];

const HOUR_MS = DAY_MS / 24;
/** On which day a period begins where the app says no other, as it stands in a sentence. */
export const UsualDay = {
  [Every.DAY]: "",
  [Every.WEEK]: " on Monday",
  [Every.MONTH]: " on the 1st",
  [Every.YEAR]: " on January 1st",
} as const;
/** The same, as `beginningOn` says it. */
const UsualBeginning = {
  [Every.DAY]: "",
  [Every.WEEK]: "1",
  [Every.MONTH]: "1",
  [Every.YEAR]: "1-1",
} as const;

/** The days, weeks, months or years of one time zone. */
export class Calendar {
  readonly every: Every;
  readonly timeZone: string;
  readonly #dates: Intl.DateTimeFormat;
  #known: Periods | undefined;
  /** For callers who begin on a day of their own. There are never more than a year has days. */
  readonly #knownFrom = new Map<string, Periods>();

  /** Throws for a time zone that doesn't exist. */
  constructor(every: Every, timeZone: string) {
    this.every = every;
    this.timeZone = timeZone;
    this.#dates = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
  }

  /** From a beginning that `beginningOn` gave, or else from the usual one. */
  periodsAt(now: number, beginning?: string): Periods {
    const known = beginning === undefined ? this.#known : this.#knownFrom.get(beginning);
    if (known !== undefined && known[1] <= now && now < known[2]) return known;
    const from = beginning ?? UsualBeginning[this.every];
    const today = this.dayAt(now);
    const begins = (steps: number) => this.#beginningOf(firstDay(this.every, from, today, steps));
    const periods = [begins(-1), begins(0), begins(1), begins(2)] as const;
    if (beginning === undefined) this.#known = periods;
    else this.#knownFrom.set(beginning, periods);
    return periods;
  }

  /**
   * What of a day matters for all periods that begin on it: `31` for months, `1-31` for years, and `6` for the Saturday
   * of weeks. The day comes in days since 1970, as below.
   */
  beginningOn(day: number): string {
    const date = new Date(day * DAY_MS);
    if (this.every === Every.WEEK) return `${date.getUTCDay()}`;
    const month = this.every === Every.YEAR ? `${date.getUTCMonth() + 1}-` : "";
    return `${month}${date.getUTCDate()}`;
  }

  /** The date that a calendar on the wall shows, in days since 1970. */
  dayAt(moment: number): number {
    if (this.timeZone === "UTC") return Math.floor(moment / DAY_MS);
    const shown: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
    for (const { type, value } of this.#dates.formatToParts(moment)) shown[type] = Number(value);
    const { year = 0, month = 0, day = 0 } = shown;
    return Date.UTC(year, month - 1, day) / DAY_MS;
  }

  /**
   * The first moment of a date. Where the clocks skip midnight, that is later, and where they show it twice, the first
   * of the two. No time zone is more than 14 hours ahead of UTC, or 12 behind.
   */
  #beginningOf(day: number): number {
    let before = day * DAY_MS - 15 * HOUR_MS;
    let after = day * DAY_MS + 13 * HOUR_MS;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (this.dayAt(middle) >= day) after = middle;
      else before = middle;
    }
    return after;
  }
}

/**
 * The first date of the period that comes so many `steps` after the one with this day in it. The 31st is the last day of a
 * shorter month, and comes back in the next long one, as February 29 does.
 */
function firstDay(every: Every, beginning: string, day: number, steps: number): number {
  if (every === Every.DAY) return day + steps;
  const date = new Date(day * DAY_MS);
  if (every === Every.WEEK)
    return day - ((date.getUTCDay() + 7 - Number(beginning)) % 7) + 7 * steps;
  const [dayInMonth = 1, monthInYear] = beginning.split("-").map(Number).reverse();
  const inMonth = (month: number) => {
    const year = date.getUTCFullYear();
    return Math.min(Date.UTC(year, month, dayInMonth), Date.UTC(year, month + 1, 0)) / DAY_MS;
  };
  const month = monthInYear === undefined ? date.getUTCMonth() : monthInYear - 1;
  const stepsFromMonth = inMonth(month) <= day ? steps : steps - 1;
  return inMonth(month + stepsFromMonth * (every === Every.YEAR ? 12 : 1));
}
