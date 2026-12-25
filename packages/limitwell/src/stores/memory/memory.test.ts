import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreLimit, StorePart } from "../store.js";
import { createRandom } from "../suite/random.js";
import { memory } from "./memory.js";

const NOW = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
/** Memory has no use for the call that a shared store can give up. */
const CALL = { signal: new AbortController().signal };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

function limitFor(caller: string, changes: Partial<StoreLimit> = {}): StoreLimit {
  const size = changes.size ?? 5;
  return {
    kind: "RATE",
    limiter: "app",
    name: "perUser",
    key: `app:perUser:${caller}`,
    units: 1,
    size,
    microsecondsPerUnit: (MINUTE * 1000) / size,
    countsForMs: 0,
    groupMs: 0,
    tellFrees: false,
    enforced: true,
    ...changes,
  };
}
const EXACT = { countsForMs: MINUTE, groupMs: 1 };
const OPEN = { kind: "CONCURRENCY", microsecondsPerUnit: 0 } as const;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BLOCK = { block: { firstMs: HOUR, mostMs: 4 * HOUR } };

/** So much in a calendar month, for a clock that is in the month of `now`. */
function monthly(now: number): Partial<StoreLimit> {
  const date = new Date(now);
  const begins = (months: number) => {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
  };
  const periods = [begins(-1), begins(0), begins(1), begins(2)] as const;
  return { kind: "QUOTA", microsecondsPerUnit: 0, periods };
}

function openStore(maxCallers?: number) {
  const store = memory(maxCallers === undefined ? {} : { maxCallers });
  const dropped: (string | undefined)[] = [];
  store.onNotice?.((_, about) => dropped.push(about?.limit));
  let number = 0;
  const ask = async (...limits: StoreLimit[]) =>
    store.check({ process: "p", number: ++number, limits, placeLastsMs: 30_000 }, CALL);
  const left = async (limit: StoreLimit) => (await store.inspect([limit], CALL))[0]?.left;
  return { store, ask, left, dropped };
}

it.each([
  ["that gets in", { units: 1 }],
  ["that it refuses", { units: 5 }],
  ["for which a limit that only watches has no room", { units: 5, enforced: false }],
])(
  "forgets a few callers whose time is over with each request, also with one %s",
  async (_, changes) => {
    const { ask, left } = openStore();
    const callers = Array.from({ length: 100 }, (_, i) => limitFor(`caller ${i}`, { units: 5 }));
    for (const caller of callers) await ask(caller);
    vi.setSystemTime(NOW + 2 * MINUTE);
    for (let i = 0; i < 5; i++) await ask(limitFor("later", changes));
    // On a clock that was set back, what is still kept counts again.
    vi.setSystemTime(NOW + 1);
    const forgotten = (await Promise.all(callers.map(left))).filter((units) => units === 5);
    expect(forgotten).toHaveLength(5 * 4);
  },
);

describe("a store that is full", () => {
  it.each([
    ["at a pace", {}],
    ["counted exactly", EXACT],
  ])("keeps the caller who used up a limit, beside many other names, %s", async (_, meaning) => {
    const { ask, left, dropped } = openStore(10);
    await ask(limitFor("guilty", { ...meaning, units: 5 }));
    for (let i = 0; i < 100; i++) await ask(limitFor(`name ${i}`, meaning));
    expect(await left(limitFor("guilty", meaning))).toBe(0);
    expect(dropped).toHaveLength(91);
    expect(new Set(dropped)).toEqual(new Set(["perUser"]));
  });

  it("keeps the caller who used up a quota, beside many who used a little of it", async () => {
    const { ask, left } = openStore(10);
    await ask(limitFor("early", { ...monthly(NOW), units: 1 }));
    await ask(limitFor("used up", { ...monthly(NOW), units: 5 }));
    for (let i = 0; i < 100; i++) await ask(limitFor(`name ${i}`, monthly(NOW)));
    expect(await left(limitFor("used up", monthly(NOW)))).toBe(0);
    expect(await left(limitFor("early", monthly(NOW)))).toBe(5);
  });

  it("drops the counts of a period that is over before those of today", async () => {
    const { ask, left, dropped } = openStore(10);
    vi.setSystemTime(Date.UTC(2026, 0, 31));
    for (let i = 0; i < 10; i++) await ask(limitFor(`before ${i}`, { ...monthly(NOW), units: 5 }));
    const later = Date.UTC(2026, 1, 1) + 1000;
    vi.setSystemTime(later);
    for (let i = 0; i < 10; i++) await ask(limitFor(`today ${i}`, monthly(later)));
    expect(await left(limitFor("today 0", monthly(later)))).toBe(4);
    expect(dropped).toEqual([]);
  });

  it("keeps a caller who is blocked, also when nothing of the limit is used any more", async () => {
    const { ask } = openStore(10);
    for (let i = 0; i < 6; i++) await ask(limitFor("blocked", BLOCK));
    vi.setSystemTime(NOW + 2 * MINUTE);
    for (let i = 0; i < 100; i++) await ask(limitFor(`name ${i}`, { ...BLOCK, units: 4 }));
    expect((await ask(limitFor("blocked", BLOCK))).admitted).toBe(false);
  });

  it("never drops a caller with open work, also when nobody else is there", async () => {
    const { ask, left } = openStore(2);
    const callers = ["a", "b", "c", "d"].map((name) => limitFor(name, OPEN));
    for (const caller of callers) await ask(caller);
    expect(await Promise.all(callers.map(left))).toEqual([4, 4, 4, 4]);
  });

  it("drops nobody for a request that was refused", async () => {
    const { ask, left } = openStore(2);
    await ask(limitFor("a", OPEN));
    await ask(limitFor("b", OPEN));
    await ask(limitFor("used up", { units: 5 }));
    const { admitted } = await ask(limitFor("a", { ...OPEN, units: 5 }));
    expect(admitted).toBe(false);
    expect(await left(limitFor("used up"))).toBe(0);
  });

  it("drops first what is back to nothing at the pace, although it still counts exactly", async () => {
    const { ask, left, dropped } = openStore(2);
    const exact = (caller: string, units: number) => limitFor(caller, { ...EXACT, units });
    await ask(exact("early", 1));
    vi.setSystemTime(NOW + MINUTE / 3);
    await ask(exact("large", 5));
    expect(await left(exact("early", 0))).toBe(4);
    await ask(exact("late", 1));
    expect(
      await Promise.all(["early", "large", "late"].map((name) => left(exact(name, 0)))),
    ).toEqual([5, 0, 4]);
    expect(dropped).toEqual(["perUser"]);
  });

  it("drops nobody for a caller who comes again, also while there are a few too many", async () => {
    const { ask, dropped } = openStore(150);
    // Twice, so that each has to go to its place before it can be dropped, and one request sends only 100 there.
    for (let i = 0; i < 300; i++) await ask(limitFor(`known ${i % 150}`));
    await ask(limitFor("new"));
    await ask(limitFor("known 149"));
    expect(dropped).toEqual([]);
  });

  it("has room for each limit apart", async () => {
    const { ask, left } = openStore(3);
    await ask(limitFor("a"));
    for (let i = 0; i < 50; i++) await ask(limitFor(`b${i}`, { name: "other", key: `other:${i}` }));
    expect(await left(limitFor("a"))).toBe(4);
  });

  it("says nothing about counts of which nothing is used any more", async () => {
    const { ask, dropped } = openStore(1);
    for (let i = 0; i < 50; i++) {
      await ask(limitFor(`caller ${i}`));
      vi.setSystemTime(Date.now() + MINUTE / 5);
    }
    expect(dropped).toEqual([]);
  });
});

describe("the clock of the computer", () => {
  it.each([
    ["at a pace", {}, 12_000],
    ["counted exactly", EXACT, 60_000],
  ])("steps back, and the count goes on from there, %s", async (_, meaning, waitMs) => {
    const { ask } = openStore();
    await ask(limitFor("a", { ...meaning, units: 5 }));
    vi.setSystemTime(NOW - 60 * MINUTE);
    const refused = await ask(limitFor("a", meaning));
    expect(refused.limits[0]).toMatchObject({ room: false, waitMs });
    vi.setSystemTime(Date.now() + waitMs);
    expect((await ask(limitFor("a", meaning))).admitted).toBe(true);
  });

  it("remembers a pause also at a limit that lets nobody through", async () => {
    const { store } = openStore();
    const limit = limitFor("a", { size: 0, units: 0, microsecondsPerUnit: MINUTE * 1000 });
    await store.pause({ process: "p", number: 1, limit, ms: 10_000 }, CALL);
    expect(await store.inspect([limit], CALL)).toMatchObject([{ room: false }]);
  });

  it("steps back during a pause, which lasts as long as it was meant to", async () => {
    const { store, ask } = openStore();
    await store.pause({ process: "p", number: 1, limit: limitFor("a"), ms: 10_000 }, CALL);
    vi.setSystemTime(NOW - 60 * MINUTE);
    expect((await ask(limitFor("a"))).limits[0]?.waitMs).toBe(10_000);
  });
});

it("lets a failure drain at the pace of the limit that counted it, after the limit was changed", async () => {
  const { store, ask } = openStore();
  const fail = async (size: number, check: number) => {
    const limit = limitFor("a", { kind: "FAILURES", size });
    const { limits } = await ask(limit);
    const parts = [{ limit, mark: limits[0]?.mark ?? "", cost: 1 }];
    await store.finish({ process: "p", number: 100 + check, check, parts }, CALL);
    return limit;
  };
  await fail(5, 1);
  const lowered = await fail(4, 2);
  const [state] = await store.inspect([lowered], CALL);
  expect(state?.fullAgainMs).toBe(30_000);
});

it("remembers for as long as the longest block how many there were, also when the clock steps back", async () => {
  const { ask } = openStore();
  const block = async () => {
    for (let i = 0; i < 5; i++) await ask(limitFor("a", BLOCK));
    return Number((await ask(limitFor("a", BLOCK))).limits[0]?.waitMs);
  };
  const forget = async () => {
    for (let i = 0; i < 20; i++) await ask(limitFor(`other ${i}`, BLOCK));
  };
  expect(await block()).toBe(HOUR);
  vi.setSystemTime(NOW + HOUR + 4 * HOUR - 2000);
  await forget();
  expect(await block()).toBe(2 * HOUR);
  vi.setSystemTime(NOW - DAY);
  expect((await ask(limitFor("a", BLOCK))).limits[0]?.waitMs).toBe(2 * HOUR);
  vi.setSystemTime(NOW - DAY + 2 * HOUR + 4 * HOUR);
  expect(await block()).toBe(HOUR);
});

it("begins a new period at the very moment at which the last one ends", async () => {
  const { ask } = openStore();
  const { periods = [0, 0, 0, 0] } = monthly(NOW);
  const limit = limitFor("a", { ...monthly(NOW), units: 5 });
  vi.setSystemTime(periods[2] - 1);
  expect((await ask(limit)).admitted).toBe(true);
  expect((await ask(limit)).limits[0]).toMatchObject({ room: false, waitMs: 1 });
  vi.setSystemTime(periods[2]);
  expect((await ask(limit)).admitted).toBe(true);
});

describe("random use of a quota beside a limit that blocks", () => {
  const PERIOD = 10 * MINUTE;
  const FIRST = 20 * MINUTE;
  const MOST = 65 * MINUTE;
  const STEPS = [0, 1, 1000, MINUTE, PERIOD, FIRST, MOST, 4 * HOUR, 9 * DAY];
  const MONTHLY = 60;
  const AT_ONCE = 3;

  interface Used {
    readonly at: number;
    readonly check: number;
    units: number;
    mark: string;
  }

  /** What happened, and nothing worked out from it but by going through all of it. */
  class PlainList {
    readonly monthly: Used[] = [];
    readonly hits: number[] = [];
    readonly #blocks: { readonly from: number; readonly until: number }[] = [];

    leftThisMonth(now: number): number {
      const month = new Date(now).toISOString().slice(0, 7);
      const used = this.monthly.filter(({ at }) => new Date(at).toISOString().startsWith(month));
      return MONTHLY - used.reduce((sum, { units }) => sum + units, 0);
    }

    isFull(now: number): boolean {
      return this.hits.filter((at) => at + PERIOD > now).length >= AT_ONCE;
    }

    blockEndsIn(now: number): number {
      return Math.max(0, (this.#blocks.at(-1)?.until ?? 0) - now);
    }

    /** Twice as long for each one before it, as far back as they followed one another. */
    block(now: number): void {
      if (this.blockEndsIn(now) > 0) return;
      let times = 0;
      let next = now;
      for (const { from, until } of this.#blocks.toReversed()) {
        if (next - until >= MOST) break;
        times++;
        next = from;
      }
      this.#blocks.push({ from: now, until: now + Math.min(MOST, FIRST * 2 ** times) });
    }
  }

  it.each(
    (["RATE", "FAILURES"] as const).flatMap((kind) => [1, 2, 3, 4].map((seed) => ({ kind, seed }))),
  )("is decided as a plain list of what happened says: $kind, seed $seed", async (row) => {
    const { kind, seed } = row;
    const draw = createRandom(seed);
    const { store, ask, left } = openStore();
    const list = new PlainList();
    const limit = limitFor("a", {
      kind,
      size: AT_ONCE,
      countsForMs: PERIOD,
      groupMs: 1,
      block: { firstMs: FIRST, mostMs: MOST },
    });
    let calls = 0;
    const finish = async (check: number, part: StorePart) => {
      return (await store.finish({ process: "p", number: ++calls, check, parts: [part] }, CALL))[0];
    };
    for (let check = 1; check <= 700; check++) {
      const now = Date.now() + draw(1 + (STEPS[draw(STEPS.length)] ?? 0));
      vi.setSystemTime(now);
      const units = draw(9);
      const quota = limitFor("a", { ...monthly(now), name: "q", key: "q", size: MONTHLY, units });
      const answer = await ask(limit, quota);

      if (list.isFull(now)) list.block(now);
      const blocked = list.blockEndsIn(now);
      const monthEndsIn = (quota.periods?.[2] ?? 0) - now;
      const waits = [blocked, units > list.leftThisMonth(now) ? monthEndsIn : 0];
      expect(answer.limits.map(({ waitMs }) => waitMs)).toEqual(waits);
      expect(answer.admitted).toBe(waits.every((ms) => ms === 0));

      if (answer.admitted) {
        list.monthly.push({ at: now, check, units, mark: answer.limits[1]?.mark ?? "" });
        const cost = kind === "RATE" ? 1 : Math.min(1, draw(3));
        if (kind === "FAILURES") await finish(check, { limit, mark: "", cost });
        if (cost === 1) list.hits.push(now);
        if (kind === "FAILURES" && cost === 1 && list.isFull(now)) list.block(now);
      }
      const old = list.monthly.at(-1 - draw(4));
      if (old !== undefined && draw(3) === 0) {
        const cost = draw(15);
        const part = { limit: { ...quota, units: old.units }, mark: old.mark, cost };
        old.mark = (await finish(old.check, part)) ?? "";
        old.units = cost;
      }
      const seen = await left({ ...quota, units: 0 });
      expect(seen).toBe(Math.max(0, list.leftThisMonth(now)));
    }
  });
});

describe("memory()", () => {
  it.each([
    [{ maxCallers: 0 }, "maxCallers is 0. Write a whole number, 1 or more"],
    [{ maxCallers: 2.5 }, "maxCallers is 2.5"],
    [{ maxCallers: "5" }, 'maxCallers is "5"'],
    [{ maxCaller: 5 }, 'memory() has no option "maxCaller". It has maxCallers'],
  ])("refuses %o", (options, sentence) => {
    expect(() => memory(options as { maxCallers: number })).toThrow(sentence);
  });
});

it("keeps the attempts that are under way when one of them begins a block", async () => {
  const { store, ask } = openStore();
  const limit = limitFor("ada", { kind: "FAILURES", size: 2, ...EXACT, ...BLOCK });
  for (let i = 0; i < 2; i++) expect((await ask(limit)).admitted).toBe(true);
  const places = [1, 2].map((check) => ({ check, limit, putBack: false }));
  for (const [check, gone] of [
    [1, [0]],
    [2, [0, 1]],
  ] as const) {
    const parts = [{ limit, mark: "", cost: 2 }];
    await store.finish({ process: "p", number: 2 + check, check, parts }, CALL);
    expect(await store.renew({ process: "p", places, placeLastsMs: 30_000 }, CALL)).toEqual(gone);
  }
});

it.each([1, 2])(
  "a clock that goes back changes what counts exactly also for who only looks, after %i",
  async (requests) => {
    const { ask, left } = openStore();
    const limit = limitFor("ada", EXACT);
    for (let i = 0; i < requests; i++) await ask(limit);
    vi.setSystemTime(NOW - 30_000);
    expect(await left(limit)).toBe(5 - requests);
    // They counted until a minute after the look, and not until a minute after they came.
    vi.setSystemTime(NOW + 29_999);
    expect(await left(limit)).toBe(5 - requests);
    vi.setSystemTime(NOW + 30_000);
    expect(await left(limit)).toBe(5);
  },
);
