import { describe } from "../reports/describe.js";
import { checkBlock } from "./block.js";
import { Calendar } from "./calendar.js";
import { Burst, Every, OverLimit, StoreDown } from "./choices.js";
import { type Duration, durationMs } from "./duration.js";
import { LimitKind, type LimitSettings, type OptionalSetting, type WaitSettings } from "./limit.js";
import { LimitError } from "./limit-error.js";
import { readOptions } from "./own-options.js";
import { type CheckedSize, checkNumber, checkSize, isWhole } from "./size.js";

/** How long an attempt waits for others whose outcome isn't known yet, when the app says nothing. */
const UNDECIDED_WAIT_MS = 2000;

/** So many may wait at one limit in one process, when the app says nothing. */
export const MAY_WAIT = 1000;
const WAIT = ["waitUpTo", "maxWaiting", "takeTurns", "callerFrom"] as const;
const NUMBERS_OF_WAITING = ["perCaller", "total"] as const;

const COMMON_OPTIONS = ["overLimit", "whenStoreDown", "fallback"] as const;
const OptionsByKind = {
  RATE: [...COMMON_OPTIONS, "burst", "counts", "block"],
  CONCURRENCY: [...COMMON_OPTIONS, "counts"],
  FAILURES: [...COMMON_OPTIONS, "burst", "block"],
  QUOTA: [...COMMON_OPTIONS, "counts", "timeZone", "begins"],
} as const;
const CallByKind = {
  RATE: "rate()",
  CONCURRENCY: "concurrency()",
  FAILURES: "failures()",
  QUOTA: "quota()",
} as const;

type OptionName = (typeof OptionsByKind)[LimitKind][number];
type OwnOptions = Partial<Readonly<Record<OptionName, unknown>>>;

/** Checks what the app wrote about one limit. `per` is a time, what a quota is for, and absent for open work. */
export function checkSettings(
  kind: LimitKind,
  size: unknown,
  per: Duration | Every | undefined,
  options: unknown,
): LimitSettings {
  const own: OwnOptions = readOptions<OptionName>(options, OptionsByKind[kind], CallByKind[kind]);
  const checkedSize = checkSize(size, "The limit");
  const hasPeriod = kind === LimitKind.RATE || kind === LimitKind.FAILURES;
  const periodMs = hasPeriod ? durationMs(per as Duration, "The period") : 0;
  const calendar = kind === LimitKind.QUOTA ? readCalendar(per, own.timeZone) : undefined;
  const { logOnly, wait } = checkOverLimit(own.overLimit, kind);
  const unit = checkUnit(own.counts);
  const defaults = new Set<OptionalSetting>();
  if (own.overLimit === undefined) defaults.add("overLimit");
  if (own.whenStoreDown === undefined) defaults.add("whenStoreDown");
  return {
    kind,
    size: checkedSize,
    periodMs,
    calendar,
    begins: checkBegins(own.begins, calendar),
    block: checkBlock(own.block, { kind, periodMs, unit, wait }),
    pace: own.burst !== undefined,
    burst: checkBurst(own.burst, checkedSize),
    fallback: checkFallback(own.fallback, checkedSize),
    logOnly,
    wait,
    ...checkStoreDown(own.whenStoreDown, checkedSize),
    unit,
    defaults,
  };
}

function readCalendar(every: unknown, timeZone: unknown = "UTC"): Calendar {
  const known = Object.values(Every).find((one) => one === every);
  if (known === undefined)
    throw new LimitError(
      `The quota is for ${describe(every)}. Write Every.DAY, Every.WEEK, Every.MONTH or Every.YEAR. For any other length of time use rate()`,
    );
  const calendar = isZoneName(timeZone) ? createCalendar(known, timeZone) : undefined;
  if (calendar !== undefined) return calendar;
  throw new LimitError(
    `There is no time zone ${describe(timeZone)}. Write its name, such as "Europe/Berlin", or leave it out for UTC`,
  );
}

function checkBegins(begins: unknown, calendar: Calendar | undefined): LimitSettings["begins"] {
  if (begins === undefined) return undefined;
  if (calendar?.every === Every.DAY)
    throw new LimitError(
      "A quota for a day begins at midnight for everybody. Leave begins out, or write Every.WEEK, Every.MONTH or Every.YEAR",
    );
  if (typeof begins === "function") return begins as (who: unknown) => unknown;
  throw new LimitError(
    `begins is ${describe(begins)}. Write a function that says the day for a caller, such as (who) => who.paidSince`,
  );
}

/** A number of hours beside UTC, which newer platforms take too, would be wrong for half of the year. */
function isZoneName(timeZone: unknown): timeZone is string {
  return typeof timeZone === "string" && /^[a-z]/i.test(timeZone);
}

/** Nothing when the platform knows no such time zone. */
function createCalendar(every: Every, timeZone: string): Calendar | undefined {
  try {
    return new Calendar(every, timeZone);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function checkBurst(burst: unknown, size: CheckedSize): CheckedSize | undefined {
  if (burst === undefined || burst === Burst.WHOLE_LIMIT) return undefined;
  if (typeof burst === "string")
    throw new LimitError(
      `The burst is ${describe(burst)}. Write a number, or Burst.WHOLE_LIMIT for the limit itself`,
    );
  const checked = checkBeside(burst, size, "The burst");
  const plans = typeof size === "object" ? Object.keys(size) : [undefined];
  for (const plan of plans)
    if (numberAt(checked, plan) === 0 && numberAt(size, plan) !== 0)
      throw new LimitError(
        `The burst${plan === undefined ? "" : ` for "${plan}"`} is 0, so nobody would ever get through. The least is 1: one after the other`,
      );
  return checked;
}

/** A second number is one for everybody, or has the same shape as the size: the same plans, or a function. */
function checkBeside(beside: unknown, size: CheckedSize, what: string): CheckedSize {
  const checked = checkSize(beside, what);
  if (typeof checked === "function" && typeof size !== "function")
    throw new LimitError(`${what} is a function, and the limit isn't. Write a number`);
  if (typeof checked !== "object") return checked;
  if (typeof size !== "object")
    throw new LimitError(
      `${what} has a number for each plan, and the limit hasn't. Write one number`,
    );
  const missing = Object.keys(size).find((plan) => !Object.hasOwn(checked, plan));
  if (missing !== undefined)
    throw new LimitError(`${what} has no number for "${missing}", which is a plan of the limit`);
  return checked;
}

function numberAt(size: CheckedSize, plan: string | undefined): number | undefined {
  if (typeof size === "number") return size;
  return typeof size === "object" && plan !== undefined ? size[plan] : undefined;
}

function checkFallback(fallback: unknown, size: CheckedSize): number | undefined {
  if (typeof size !== "function") {
    if (fallback === undefined) return undefined;
    throw new LimitError("fallback stands beside a size that is a function, and this one is none");
  }
  if (isWhole(fallback)) return checkNumber(fallback, "The fallback");
  throw new LimitError(
    `The size is a function, so write what holds when it gives no number, or when nobody can be named, such as { fallback: 60 }. It is ${describe(fallback)}`,
  );
}

function checkOverLimit(
  overLimit: unknown,
  kind: LimitKind,
): Pick<LimitSettings, "logOnly" | "wait"> {
  if (overLimit === undefined) {
    const wait = {
      upToMs: UNDECIDED_WAIT_MS,
      perCaller: undefined,
      total: undefined,
      takeTurns: false,
      callerFrom: undefined,
    };
    return { logOnly: false, wait: kind === LimitKind.FAILURES ? wait : undefined };
  }
  if (typeof overLimit === "object" && overLimit !== null) {
    if (kind !== LimitKind.QUOTA) return { logOnly: false, wait: checkWait(overLimit) };
    throw new LimitError(
      "A quota can't wait: it may take weeks until there is room again. Write OverLimit.REFUSE or OverLimit.LOG_ONLY",
    );
  }
  if (overLimit !== OverLimit.REFUSE && overLimit !== OverLimit.LOG_ONLY)
    throw new LimitError(
      `overLimit is ${describe(overLimit)}. Write OverLimit.REFUSE, OverLimit.LOG_ONLY, or a wait such as { waitUpTo: { seconds: 5 } }`,
    );
  return { logOnly: overLimit === OverLimit.LOG_ONLY, wait: undefined };
}

function checkWait(wait: object): WaitSettings {
  const misplaced = NUMBERS_OF_WAITING.find((name) => Object.hasOwn(wait, name));
  if (misplaced !== undefined)
    throw new LimitError(
      `${misplaced} stands inside maxWaiting, such as { maxWaiting: { ${misplaced}: 20 } }`,
    );
  const own = readOptions(wait, WAIT, "overLimit");
  const { waitUpTo, maxWaiting, takeTurns = false, callerFrom } = own;
  if (typeof takeTurns !== "boolean")
    throw new LimitError(`takeTurns is ${describe(takeTurns)}. Write true or false`);
  if (callerFrom !== undefined && typeof callerFrom !== "string")
    throw new LimitError(
      `callerFrom is ${describe(callerFrom)}. Write the name of the limit whose caller is meant, such as "perUser"`,
    );
  // A timer of more than 24.8 days ends at once, so a day is the longest that anything here waits.
  const upToMs = durationMs(waitUpTo as Duration, "waitUpTo", { longestDays: 1 });
  return { upToMs, ...checkMaxWaiting(maxWaiting), takeTurns, callerFrom };
}

function checkMaxWaiting(maxWaiting: unknown): Pick<WaitSettings, "perCaller" | "total"> {
  const own = readOptions(maxWaiting, NUMBERS_OF_WAITING, "maxWaiting");
  const perCaller = checkWaiting("perCaller", own.perCaller);
  const total = checkWaiting("total", own.total);
  if (perCaller !== undefined && total !== undefined && perCaller > total)
    throw new LimitError(
      `maxWaiting lets ${perCaller} of one caller wait, and ${total} altogether. Write a total of ${perCaller} or more`,
    );
  // Else the usual total ends before one caller has as many.
  if (total === undefined && perCaller !== undefined && perCaller > MAY_WAIT)
    return { perCaller, total: perCaller };
  return { perCaller, total };
}

function checkWaiting(name: string, many: unknown): number | undefined {
  if (many === undefined) return undefined;
  if (isWhole(many) && many >= 1) return many;
  throw new LimitError(
    `${name} is ${describe(many)}. Write a whole number, 1 or more. When nobody may wait, write OverLimit.REFUSE`,
  );
}

function checkStoreDown(
  storeDown: unknown,
  size: CheckedSize,
): Pick<LimitSettings, "whenStoreDown" | "countInProcess"> {
  if (storeDown === undefined)
    return { whenStoreDown: StoreDown.COUNT_IN_PROCESS, countInProcess: undefined };
  if (typeof storeDown === "object" && storeDown !== null) {
    const { countInProcess } = readOptions(storeDown, ["countInProcess"], "whenStoreDown");
    return {
      whenStoreDown: StoreDown.COUNT_IN_PROCESS,
      countInProcess: checkBeside(countInProcess, size, "countInProcess"),
    };
  }
  const choice = Object.values(StoreDown).find((known) => known === storeDown);
  if (choice === undefined)
    throw new LimitError(
      `whenStoreDown is ${describe(storeDown)}. Write one of ${Object.keys(StoreDown)
        .map((name) => `StoreDown.${name}`)
        .join(", ")}, or a number for each process such as { countInProcess: 7 }`,
    );
  return { whenStoreDown: choice, countInProcess: undefined };
}

function checkUnit(unit: unknown): string | undefined {
  if (unit === undefined || (typeof unit === "string" && unit !== "")) return unit;
  throw new LimitError(`counts is ${describe(unit)}. Write the name of a unit, such as "tokens"`);
}
