import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressKey,
  concurrency,
  defineLimits,
  Every,
  failures,
  type Limits,
  type Observer,
  Override,
  quota,
  rate,
  skip,
} from "../src/index.ts";
import { BreakableStore } from "./breakable-store.ts";

/** What an app has instead of a value when it forgot an `await`, on a day when its database is away. */
function promise(): never {
  return Promise.reject(new Error("the database is away")) as never;
}

/** What an app has instead of a function that answers at once, when it wrote `async`. */
async function asyncFunction(): Promise<never> {
  throw new Error("the database is away");
}

const minute = { minutes: 1 };
const log = () => undefined;
const work = () => undefined;
const units = { counts: "tokens" } as const;

const perUser = () => defineLimits({ perUser: rate(5, minute) }, { log });
const tokens = () => defineLimits({ tokens: rate(5, minute, units) }, { log });
const exports = () => defineLimits({ exports: concurrency(5) }, { log });
const signIns = () => defineLimits({ signIns: failures(5, minute) }, { log });

async function holdTokens() {
  const held = await tokens().hold({ tokens: "ada" }, { cost: { tokens: 1 } });
  if (!held.ok) throw new Error("There was room");
  return held;
}

async function holdSignIn() {
  const held = await signIns().hold({ signIns: "ada" });
  if (!held.ok) throw new Error("There was room");
  return held;
}

const five = () => 5;
/** The same as `five` for the compiler, for a function that was written with `async`. */
const later = asyncFunction as never as typeof five;

function takeWith({ size = five, burst = five, countInProcess = five }) {
  const whenStoreDown = { countInProcess };
  const perUser = rate(size, minute, { fallback: 5, burst, whenStoreDown });
  return defineLimits({ perUser }, { log, store: new BreakableStore() }).take({ perUser: "ada" });
}

async function observe(observer: Partial<Record<keyof Observer, () => unknown>>) {
  const limits = defineLimits({ exports: concurrency(5) }, { log, observe: [observer] });
  // A caller without a name, so that there is something to notice.
  const held = await limits.hold({ exports: "" });
  if (held.ok) await held.end();
}

type Uses = Readonly<Record<string, () => unknown>>;
/** One for each name there is. Without the one of a new name this file doesn't compile. */
type UsesOf<Names extends PropertyKey> = { readonly [Name in Names]: () => unknown };

type Calls = keyof Limits<{ perUser: ReturnType<typeof rate> }>;

/** The caller, in every call that names one. */
const callers: UsesOf<Exclude<Calls, "explain" | "close">> = {
  take: () => perUser().take({ perUser: promise() }),
  run: () => exports().run({ exports: promise() }, work),
  hold: () => exports().hold({ exports: promise() }),
  inspect: () => perUser().inspect({ perUser: promise() }),
  reset: () => perUser().reset({ perUser: promise() }),
  pause: () => perUser().pause({ perUser: promise() }, minute),
};

const more: Uses = {
  "the id of a caller": () => perUser().take({ perUser: { id: promise() } as never }),
  "the plan of a caller": () => {
    const limits = defineLimits({ perUser: rate({ free: 5 }, minute) }, { log });
    return limits.take({ perUser: { id: "ada", plan: promise() } });
  },
  "a plan when `override` lets everybody through": () => {
    const off = { log, override: () => Override.OFF };
    const limits = defineLimits({ perUser: rate({ free: 5 }, minute) }, off);
    return limits.take({ perUser: { id: "ada", plan: promise() } });
  },
  "a caller behind a cost that can't be used": () => {
    const settings = { tokens: rate(5, minute, units), perUser: rate(5, minute) };
    const limits = defineLimits(settings, { log });
    return limits.take({ tokens: "ada", perUser: promise() }, { cost: { tokens: Number.NaN } });
  },
  "a caller who comes while the app ends": async () => {
    const limits = exports();
    void limits.close({ within: minute });
    await limits.hold({ exports: promise() });
  },
  "an address": () => addressKey(promise()),
};

const kinds = () =>
  defineLimits(
    {
      perUser: rate(5, minute),
      exports: concurrency(5),
      blocked: rate(5, minute, { block: { for: minute } }),
    },
    { log },
  );

/** A question that is refused before anybody asks who it is about. */
const refused: Uses = {
  "a caller before a name that is no limit": () =>
    kinds().take({ perUser: promise(), other: "ada" } as never),
  "a caller behind a name that is no limit": () =>
    kinds().inspect({ other: "ada", perUser: promise() } as never),
  "the id of a caller at a name that is no limit": () =>
    kinds().hold({ other: { id: promise() } } as never),
  "a caller beside a unit that nobody counts": () =>
    kinds().take({ perUser: promise() }, { cost: { pages: 1 } } as never),
  "a caller beside a cost without a unit": () =>
    kinds().take({ perUser: promise() }, { cost: 5 } as never),
  "a caller whose open work can't be taken": () => kinds().take({ exports: promise() } as never),
  "a caller whose open work can't be paused": () =>
    kinds().pause({ exports: promise() } as never, minute),
  "a caller whose block can't be paused": () => kinds().pause({ blocked: promise() }, minute),
};

const both = defineLimits({ tokens: rate(5, minute, units), signIns: failures(5, minute) });
type RunOptions = NonNullable<
  Parameters<typeof both.run<{ tokens: string; signIns: string }, void>>[2]
>;

const options: UsesOf<keyof RunOptions> & Uses = {
  cost: () => tokens().take({ tokens: "ada" }, { cost: promise() }),
  "a unit of the cost": () => tokens().take({ tokens: "ada" }, { cost: { tokens: promise() } }),
  "the cost at a limit that is skipped": () =>
    tokens().take({ tokens: skip }, { cost: { tokens: promise() } }),
  signal: () => perUser().take({ perUser: "ada" }, { signal: promise() }),
  failed: () => signIns().run({ signIns: "ada" }, work, { failed: promise() }),
  "the answer of `failed`": () =>
    signIns().run({ signIns: "ada" }, work, { failed: asyncFunction as never }),
  "all options": () => tokens().take({ tokens: "ada" }, promise()),
};

const others: Uses = {
  "the work": () => exports().run({ exports: "ada" }, promise()),
  "the time of a pause": () => perUser().pause({ perUser: "ada" }, promise()),
  "each unit of the time": () =>
    perUser().pause({ perUser: "ada" }, { minutes: promise(), seconds: promise() }),
  "the caller of a pause without a time": () =>
    perUser().pause({ perUser: promise() }, { minutes: -1 }),
};

const atItsEnd: Uses = {
  setCost: async () => (await holdTokens()).setCost(promise()),
  "a unit of `setCost`": async () => (await holdTokens()).setCost({ tokens: promise() }),
  "an unknown unit of `setCost`": async () =>
    (await holdTokens()).setCost({ pages: promise() } as never),
  end: async () => (await holdSignIn()).end(promise()),
  "`failed` of `end`": async () => (await holdSignIn()).end({ failed: promise() }),
};

/** A function that answers with a promise, wherever the app may give a function. */
const functions: Uses = {
  "the size": () => takeWith({ size: later }),
  "the burst": () => takeWith({ burst: later }),
  countInProcess: () => takeWith({ countInProcess: later }),
  "the day on which a quota begins": () => {
    const limits = defineLimits(
      { month: quota(5, Every.MONTH, { begins: later as never }) },
      { log },
    );
    return limits.take({ month: "ada" });
  },
  "the size of work that waits": async () => {
    const options = { fallback: 1, overLimit: { waitUpTo: { seconds: 5 } } };
    const limits = defineLimits({ exports: concurrency(later, options) }, { log });
    const first = await limits.hold({ exports: "ada" });
    const waiting = limits.hold({ exports: "ada" });
    if (first.ok) await first.end();
    await waiting;
  },
  override: () =>
    defineLimits({ perUser: rate(5, minute) }, { log, override: asyncFunction as never }).take({
      perUser: "ada",
    }),
  log: () =>
    defineLimits({ perUser: rate(5, minute) }, { log: asyncFunction }).take({ perUser: "" }),
};

const observers: UsesOf<keyof Observer> = {
  decision: () => observe({ decision: asyncFunction }),
  notice: () => observe({ notice: asyncFunction }),
  ended: () => observe({ ended: asyncFunction }),
  start: () => observe({ start: asyncFunction }),
};

describe("a promise where an app should give a value", () => {
  const unhandled = vi.fn();
  beforeEach(() => {
    unhandled.mockClear();
    process.on("unhandledRejection", unhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", unhandled);
  });

  const uses = {
    ...callers,
    ...more,
    ...refused,
    ...options,
    ...others,
    ...atItsEnd,
    ...functions,
    ...observers,
  };
  it.each(Object.entries(uses))("doesn't end the process when it rejects: %s", async (_, use) => {
    // The call itself may refuse it.
    await Promise.allSettled([(async () => use())()]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  });
});
