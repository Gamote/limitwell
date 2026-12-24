import { afterEach, describe, expect, it } from "vitest";
import { Every } from "./choices.js";
import { concurrency } from "./concurrency.js";
import { failures } from "./failures.js";
import { readSettings } from "./limit.js";
import { quota } from "./quota.js";
import { rate } from "./rate.js";

/** As an app in plain JavaScript writes them. */
const js = { rate, concurrency, failures, quota } as unknown as Record<
  "rate" | "concurrency" | "failures" | "quota",
  (...args: unknown[]) => unknown
>;
const minute = { minutes: 1 };
const waiting = (maxWaiting: unknown) => ({
  overLimit: { waitUpTo: { seconds: 5 }, maxWaiting },
});

describe("a mistake in the settings", () => {
  it.each<[string, () => unknown, string]>([
    [
      "text as a size",
      () => js.rate("100", minute),
      'The limit is "100". Write a whole number, 0 or more',
    ],
    ["nothing as a size", () => js.rate(null, minute), "The limit is null"],
    ["a size below 0", () => js.rate(-1, minute), "-1"],
    ["a size that is no number", () => js.rate(Number.NaN, minute), "NaN"],
    ["a plan without a number", () => js.rate({ free: 1, paid: undefined }, minute), "paid"],
    ["no plan at all", () => js.rate({}, minute), "plan"],
    ["no time", () => js.rate(5), "The period is undefined. Write it with its unit"],
    ["a time without a unit", () => js.rate(5, 60), "Write it with its unit"],
    ["a time that is no number", () => js.rate(5, { minutes: Number.NaN }), "NaN minutes"],
    ["a time below 0", () => js.rate(5, { hours: 1, minutes: -5 }), "-5 minutes"],
    ["a time as text", () => js.rate(5, { minutes: "5" }), "a number of 0 or more"],
    ["a misspelt unit", () => js.rate(5, { minuets: 1 }), "The units are days, hours, minutes"],
    ["a time of 0", () => js.rate(5, { minutes: 0 }), "between 1 millisecond and 366 days"],
    [
      "a time of more than a year",
      () => js.rate(5, { days: 367 }),
      "between 1 millisecond and 366 days",
    ],
    ["an option that nobody knows", () => js.rate(5, minute, { brust: 5 }), "brust"],
    ["options that are nothing", () => js.rate(5, minute, null), "and not as null"],
    ["a burst of 0", () => js.rate(5, minute, { burst: 0 }), "The burst is 0, so nobody"],
    [
      "a burst of 0 for one plan",
      () => js.rate({ a: 1, b: 2 }, minute, { burst: { a: 1, b: 0 } }),
      'The burst for "b" is 0, so nobody',
    ],
    [
      "a burst for each plan beside one size",
      () => js.rate(5, minute, { burst: { a: 1 } }),
      "The burst has a number for each plan, and the limit hasn't. Write one number",
    ],
    [
      "a function for the burst beside one size",
      () => js.rate(5, minute, { burst: () => 5 }),
      "The burst is a function, and the limit isn't. Write a number",
    ],
    ["a burst in other words", () => js.rate(5, minute, { burst: "all" }), "Burst.WHOLE_LIMIT"],
    ["a burst for a plan too few", () => js.rate({ a: 1, b: 2 }, minute, { burst: { a: 1 } }), "b"],
    [
      "a function without a fallback",
      () => js.rate(() => 5, minute),
      "such as { fallback: 60 }. It is undefined",
    ],
    [
      "a fallback that is too large",
      () => js.rate(() => 5, minute, { fallback: 1e13 }),
      "The fallback is 10000000000000. The largest is",
    ],
    ["a fallback without a function", () => js.rate(5, minute, { fallback: 5 }), "fallback"],
    ["a choice that is none", () => js.rate(5, minute, { overLimit: "WAIT" }), "WAIT"],
    [
      "nothing as a choice",
      () => js.rate(5, minute, { overLimit: null }),
      "overLimit is null. Write OverLimit.REFUSE",
    ],
    [
      "a store choice that is none",
      () => js.rate(5, minute, { whenStoreDown: "LOG_ONLY" }),
      'whenStoreDown is "LOG_ONLY". Write one of StoreDown.COUNT_IN_PROCESS, StoreDown.ALLOW, StoreDown.REFUSE, or',
    ],
    [
      "nothing as a store choice",
      () => js.rate(5, minute, { whenStoreDown: null }),
      "whenStoreDown is null",
    ],
    [
      "a store choice with an option that nobody knows",
      () => js.rate(5, minute, { whenStoreDown: { count: 5 } }),
      'whenStoreDown has no option "count"',
    ],
    [
      "text for what each process counts",
      () => js.rate(5, minute, { whenStoreDown: { countInProcess: "7" } }),
      'countInProcess is "7"',
    ],
    [
      "a wait of 25 days",
      () => js.rate(5, minute, { overLimit: { waitUpTo: { days: 25 } } }),
      "waitUpTo has to be between 1 millisecond and 1 day",
    ],
    [
      "a wait with an option that nobody knows",
      () => js.rate(5, minute, { overLimit: { waitUpTo: { seconds: 5 }, maxwaiting: 5 } }),
      'overLimit has no option "maxwaiting"',
    ],
    [
      "a wait without its time",
      () => js.concurrency(5, { overLimit: { maxWaiting: { perCaller: 5 } } }),
      "waitUpTo",
    ],
    ["a burst for open work", () => js.concurrency(5, { burst: 5 }), "burst"],
    ["a unit without a name", () => js.rate(5, minute, { counts: "" }), "counts"],
    ["a unit that is no text", () => js.rate(5, minute, { counts: 5 }), "counts is 5"],
    [
      "nobody who may wait",
      () => js.concurrency(5, waiting({ perCaller: 0 })),
      "perCaller is 0. Write a whole number, 1 or more. When nobody may wait, write OverLimit.REFUSE",
    ],
    ["half of one who waits", () => js.rate(5, minute, waiting({ total: 1.5 })), "total is 1.5"],
    [
      "a line without an end",
      () => js.rate(5, minute, waiting({ total: Number.POSITIVE_INFINITY })),
      "total is Infinity",
    ],
    [
      "more of one caller than altogether",
      () => js.rate(5, minute, waiting({ perCaller: 50, total: 40 })),
      "Write a total of 50 or more",
    ],
    [
      "one number for how many wait",
      () => js.rate(5, minute, waiting(40)),
      "maxWaiting takes its options as an object, such as { perCaller: … }",
    ],
    [
      "a list for how many wait",
      () => js.rate(5, minute, waiting([3, 40])),
      "maxWaiting takes its options as an object, such as { perCaller: … }, and not as a list",
    ],
    [
      "turns that are neither on nor off",
      () => js.rate(5, minute, { overLimit: { waitUpTo: { seconds: 5 }, takeTurns: "yes" } }),
      'takeTurns is "yes". Write true or false',
    ],
    [
      "a caller from something that is no name",
      () => js.rate(5, minute, { overLimit: { waitUpTo: { seconds: 5 }, callerFrom: 5 } }),
      'callerFrom is 5. Write the name of the limit whose caller is meant, such as "perUser"',
    ],
    [
      "a number beside the wait",
      () => js.rate(5, minute, { overLimit: { waitUpTo: { seconds: 5 }, perCaller: 20 } }),
      "perCaller stands inside maxWaiting, such as { maxWaiting: { perCaller: 20 } }",
    ],
    ["a unit for failures", () => js.failures(5, minute, { counts: "tokens" }), "counts"],
    ["a quota for a length of time", () => js.quota(5, { days: 1 }), "Write Every.DAY, Every.WEEK"],
    ["a quota for something else", () => js.quota(5, "HOUR"), 'for "HOUR". Write Every.DAY'],
    [
      "a time zone that doesn't exist",
      () => js.quota(5, "DAY", { timeZone: "Europe/Berlln" }),
      'There is no time zone "Europe/Berlln". Write its name, such as "Europe/Berlin"',
    ],
    [
      "a number of hours as a time zone",
      () => js.quota(5, "DAY", { timeZone: "+02:00" }),
      'There is no time zone "+02:00"',
    ],
    [
      "a quota that waits",
      () => js.quota(5, "DAY", { overLimit: { waitUpTo: { seconds: 5 } } }),
      "A quota can't wait",
    ],
    ["a burst for a quota", () => js.quota(5, "DAY", { burst: 5 }), "burst"],
    [
      "a day of its own for a quota for a day",
      () => js.quota(5, "DAY", { begins: () => "2026-01-31" }),
      "A quota for a day begins at midnight for everybody. Leave begins out, or write Every.WEEK, Every.MONTH or Every.YEAR",
    ],
    [
      "one day for everybody, without a function",
      () => js.quota(5, "MONTH", { begins: "2026-01-31" }),
      'begins is "2026-01-31". Write a function that says the day for a caller, such as (who) => who.paidSince',
    ],
    ["a day for a rate", () => js.rate(5, minute, { begins: () => "2026-01-31" }), "begins"],
    [
      "a block as a number",
      () => js.rate(5, minute, { block: 600 }),
      "block is 600. Write how long",
    ],
    ["nothing as a block", () => js.rate(5, minute, { block: null }), "block is null"],
    [
      "a block with an option that nobody knows",
      () => js.rate(5, minute, { block: { for: minute, until: minute } }),
      'block has no option "until"',
    ],
    ["a block without its time", () => js.rate(5, minute, { block: {} }), "block.for is undefined"],
    [
      "a longest block without a unit",
      () => js.rate(5, minute, { block: { for: minute, upTo: 5 } }),
      "block.upTo is 5",
    ],
    [
      "a block shorter than the period",
      () => js.rate(5, minute, { block: { for: { seconds: 59 } } }),
      "Write at least the same time in block.for",
    ],
    [
      "a longest block shorter than the first",
      () => js.failures(5, minute, { block: { for: { hours: 2 }, upTo: { hours: 1 } } }),
      "block.upTo is shorter than block.for",
    ],
    [
      "a block for a unit",
      () => js.rate(5, minute, { counts: "cents", block: { for: { hours: 1 } } }),
      "A limit that counts cents can't block",
    ],
    [
      "a block beside a wait",
      () => {
        const overLimit = { waitUpTo: { seconds: 5 } };
        return js.rate(5, minute, { overLimit, block: { for: { hours: 1 } } });
      },
      "A limit can't both wait and block",
    ],
    [
      "a block for open work",
      () => js.concurrency(5, { block: { for: { hours: 1 } } }),
      'concurrency() has no option "block"',
    ],
  ])("throws, and says what is wrong: %s", (_, define, says) => {
    expect(define).toThrow(
      expect.objectContaining({ name: "LimitError", message: expect.stringContaining(says) }),
    );
  });
});

it.each<[string, () => unknown]>([
  ["a time of 1 millisecond", () => rate(5, { milliseconds: 1 })],
  ["a time of a leap year", () => rate(5, { days: 366 })],
  ["a wait of a day", () => rate(5, minute, { overLimit: { waitUpTo: { days: 1 } } })],
  [
    "a burst of 0 for a plan whose limit is 0",
    () => rate({ free: 0, paid: 5 }, minute, { burst: { free: 0, paid: 1 } }),
  ],
])("takes %s", (_, define) => {
  expect(define).not.toThrow();
});

it("takes an option that is undefined for one that isn't there", () => {
  const all = { overLimit: undefined, whenStoreDown: undefined };
  const wait = { waitUpTo: { seconds: 1 } };
  const block = { for: { hours: 1 } };
  const same: readonly (readonly [unknown, unknown])[] = [
    [rate(5, minute, { ...all, burst: undefined, block: undefined }), rate(5, minute)],
    [failures(5, minute, { ...all, burst: undefined }), failures(5, minute)],
    [quota(5, Every.DAY, { ...all, timeZone: undefined }), quota(5, Every.DAY)],
    [quota(5, Every.MONTH, { ...all, begins: undefined }), quota(5, Every.MONTH)],
    [
      concurrency(5, {
        overLimit: {
          ...wait,
          maxWaiting: { perCaller: undefined, total: undefined },
          takeTurns: undefined,
          callerFrom: undefined,
        },
      }),
      concurrency(5, { overLimit: wait }),
    ],
    [
      concurrency(5, { overLimit: { ...wait, maxWaiting: undefined } }),
      concurrency(5, { overLimit: wait }),
    ],
    [rate(5, minute, { block: { ...block, upTo: undefined } }), rate(5, minute, { block })],
  ];
  for (const [given, left] of same)
    expect(readSettings(given, "perUser")).toEqual(readSettings(left, "perUser"));
});

describe("options that somebody has put on Object.prototype", () => {
  const prototype = Object.prototype as unknown as Record<string, unknown>;
  const added = { burst: 1, overLimit: "LOG_ONLY", minutes: 60 };
  const clean = () => {
    for (const name of Object.keys(added)) delete prototype[name];
  };
  afterEach(clean);

  it("change nothing", () => {
    const expected = readSettings(rate(5, { seconds: 1 }), "perUser");
    Object.assign(prototype, added);
    const settings = readSettings(rate(5, { seconds: 1 }), "perUser");
    clean();
    expect(settings).toEqual(expected);
  });
});

it("gives a block the length of the first when no longest is written, also beside an attempt that waits", () => {
  const block = { for: { hours: 1 } };
  const wait = { overLimit: { waitUpTo: { seconds: 5 } } };
  const settings = readSettings(failures(5, minute, { block, ...wait }), "signIns");
  expect(settings.block).toEqual({ firstMs: 3_600_000, mostMs: 3_600_000 });
});
