import { describe, describeNumber } from "../reports/describe.js";
import { LimitError } from "./limit-error.js";
import { hasNames } from "./own-options.js";

interface TimeUnits {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  milliseconds: number;
}

/** A length of time, such as `{ minutes: 15 }`. At least one unit; several are added up. */
export type Duration = {
  [Unit in keyof TimeUnits]: Pick<TimeUnits, Unit> & Partial<Omit<TimeUnits, Unit>>;
}[keyof TimeUnits];

const MS_IN: Readonly<TimeUnits> = {
  days: 86_400_000,
  hours: 3_600_000,
  minutes: 60_000,
  seconds: 1000,
  milliseconds: 1,
};
export const DAY_MS = MS_IN.days;

/** The length of a time in its largest whole unit, such as 15 and `minute`. */
export function inLargestUnit(ms: number): { readonly amount: number; readonly unit: string } {
  for (const [name, unitMs] of Object.entries(MS_IN))
    if (ms % unitMs === 0) return { amount: ms / unitMs, unit: name.slice(0, -1) };
  return { amount: ms, unit: "millisecond" };
}

/** Such as `15 minutes`, for a sentence. */
export function durationInWords(ms: number): string {
  const { amount, unit } = inLargestUnit(Math.ceil(ms));
  return `${describeNumber(amount)} ${unit}${amount === 1 ? "" : "s"}`;
}

/** The longest period of a limit: a year, also a leap year. */
const LONGEST_DAYS = 366;

interface DurationBounds {
  readonly longestDays?: number;
  readonly mayBeNothing?: boolean;
}

/**
 * The milliseconds of a time from the settings.
 * `what` begins the sentence of the error, such as "The time of a rate".
 */
export function durationMs(
  duration: Duration | undefined,
  what: string,
  { longestDays = LONGEST_DAYS, mayBeNothing = false }: DurationBounds = {},
): number {
  if (!hasNames(duration))
    throw new LimitError(
      `${what} is ${describe(duration)}. Write it with its unit, such as { minutes: 1 }`,
    );
  let ms = 0;
  for (const [unit, amount] of Object.entries(duration)) {
    if (!Object.hasOwn(MS_IN, unit))
      throw new LimitError(
        `${what} has the unit "${unit}". The units are ${Object.keys(MS_IN).join(", ")}`,
      );
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
      throw new LimitError(`${what} says ${describe(amount)} ${unit}. Write a number of 0 or more`);
    ms += amount * MS_IN[unit as keyof TimeUnits];
  }
  if (mayBeNothing && ms === 0) return 0;
  if (ms < 1 || ms > longestDays * DAY_MS)
    throw new LimitError(
      `${what} has to be between 1 millisecond and ${longestDays === 1 ? "1 day" : `${longestDays} days`}, and is ${ms} milliseconds`,
    );
  return ms;
}
