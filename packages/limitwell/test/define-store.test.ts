import { describe, expect, it } from "vitest";
import { concurrency, defineLimits } from "../src/index.ts";
import {
  type ChangedText,
  type DefineStoreOptions,
  defineStore,
  type StoreCall,
  type StoreLimit,
} from "../src/store.ts";
import { type OpenStores, storeSuite } from "../src/store-suite.ts";
import { exactFailures, exactRate, longQuota, rateAtPace } from "../src/stores/suite/limits.ts";
import { type Mistakes, Table, type TableOptions } from "./table.ts";

interface Database extends TableOptions {
  /** What is wrong in the `change` of each process. */
  readonly mistakes?: (index: number) => Mistakes;
}

function openOn({ mistakes, ...options }: Database): OpenStores {
  return (processes) => {
    const table = new Table(options);
    const stores = Array.from({ length: processes }, (_, i) =>
      defineStore({ name: "Table", change: table.connect(mistakes?.(i)) }),
    );
    return { stores, moveClock: table.moveClock };
  };
}

describe.each([
  { what: "deletes what is over", keepsWhatIsOver: false },
  { what: "still has what is over", keepsWhatIsOver: true },
])("a store of defineStore() on a database that $what", ({ keepsWhatIsOver }) => {
  for (const { name, run } of storeSuite)
    it(name, (test) => run(openOn({ keepsWhatIsOver }), test));
});

describe("the tests for stores notice a `change` that", () => {
  const rush = "of 1,000 requests at the same moment, exactly as many pass as fit";
  const lostPlace = "a place that nobody renews ends after its time, and not before";
  const block = "a reset ends a block in every process, and forgets those before it";

  it.each<[string, (index: number) => Mistakes, string, string]>([
    ["locks no key without a text", () => ({ locksNoMissingKey: true }), rush, "expected 5, got"],
    ["locks nothing", () => ({ locksNothing: true }), rush, "expected 5, got"],
    ["saves nothing", () => ({ savesNothing: true }), block, "3 requests in a row were let in"],
    [
      "takes the time from its own server",
      (index) => ({ clockAheadMs: index * 1000 }),
      lostPlace,
      "had ended after",
    ],
  ])("%s", async (_, mistakes, rule, message) => {
    const test = storeSuite.find(({ name }) => name === rule);
    await expect(test?.run(openOn({ mistakes }), { skip: expect.unreachable })).rejects.toThrow(
      message,
    );
  });
});

describe("defineStore()", () => {
  const HOUR_MS = 3_600_000;
  const START = 1_800_000_000_000;
  const seconds = (count: number) => START + 1000 * count;
  const call: StoreCall = { signal: new AbortController().signal };
  const block = { firstMs: 90_000, mostMs: 600_000 };
  const lastCheck = (mark: string) => ["one", 2, seconds(1), mark];

  // Has a published version saved it otherwise? Then raise `FORMAT` in `stored-counts.ts`, and only then change a row.
  it.each<{ what: string; limit: StoreLimit; pauseMs?: number; saved: object }>([
    {
      what: "a rate that counts exactly",
      limit: exactRate(5, HOUR_MS),
      saved: {
        used: 0,
        microsecondsPerUnit: 720_000_000,
        charges: [seconds(3600), 1, 1000, 1],
        checks: [lastCheck("1800000001000:1:1800003601000:1")],
      },
    },
    {
      what: "a rate at a pace",
      limit: rateAtPace(5, HOUR_MS),
      saved: {
        used: 1.9986111111111111,
        microsecondsPerUnit: 720_000_000,
        checks: [lastCheck("1800001440000:1:0:1")],
      },
    },
    {
      what: "a paused rate",
      limit: exactRate(5, HOUR_MS),
      pauseMs: 5000,
      saved: {
        used: 0,
        microsecondsPerUnit: 720_000_000,
        charges: [seconds(3600), 1, 1000, 1],
        pausedUntil: seconds(6),
      },
    },
    {
      what: "a block",
      limit: exactRate(1, HOUR_MS, { block }),
      saved: {
        used: 0,
        microsecondsPerUnit: 3_600_000_000,
        charges: [seconds(3600), 1],
        block: { until: seconds(3600), times: 1, forgetAt: seconds(4200) },
      },
    },
    {
      what: "a quota",
      limit: longQuota(5),
      saved: {
        used: 0,
        microsecondsPerUnit: 0,
        period: { endsAt: 4_102_444_800_000, lengthMs: 4_102_444_799_999, since: START, used: 2 },
        checks: [lastCheck("4102444800000:1800000001000:1")],
      },
    },
    {
      what: "open attempts",
      limit: exactFailures(5, HOUR_MS),
      saved: {
        used: 0,
        microsecondsPerUnit: 720_000_000,
        places: [
          ["one.1", 1, seconds(600)],
          ["one.2", 1, seconds(601)],
        ],
        checks: [lastCheck("1800000001000:1:1800003601000:1")],
      },
    },
  ])("saves what every version with this number understands: $what", async (row) => {
    const { limit, pauseMs, saved } = row;
    const texts = new Map<string, string>();
    let now = START;
    const store = defineStore({
      name: "Texts",
      change: (keys, decide) => {
        const values = keys.map((key) => texts.get(key));
        for (const { key, value } of decide(values, now)) texts.set(key, value);
      },
    });
    const check = { process: "one", limits: [limit], placeLastsMs: 600_000 };
    await store.check({ ...check, number: 1 }, call);
    now += 1000;
    await store.check({ ...check, number: 2 }, call);
    if (pauseMs !== undefined)
      await store.pause({ process: "one", number: 3, limit, ms: pauseMs }, call);
    expect(JSON.parse(texts.get(`1:${limit.key}`) ?? "")).toEqual({ at: now, ...saved });
  });

  it("keeps a cost that nobody can ever use up until a moment that a database can keep", async () => {
    const saved: ChangedText[] = [];
    const store = defineStore({
      name: "Texts",
      change: (keys, decide) => void saved.push(...decide(Array(keys.length), START)),
    });
    const parts = [{ limit: exactRate(5, HOUR_MS), mark: "", cost: 1e15 }];
    await store.finish({ process: "one", number: 1, check: 1, parts }, call);
    expect(saved.map(({ until }) => until)).toContain(Number.MAX_SAFE_INTEGER);
  });

  const change = () => {};

  it.each([
    [
      { change },
      'The `name` of defineStore() is undefined. Write what people call the store, such as "Postgres"',
    ],
    [{ name: "", change }, 'The `name` of defineStore() is "". Write'],
    [{ name: "Books" }, "`change` is undefined. Write a function, such as (keys, decide) => …"],
    [{ name: "Books", change, deadline: 500 }, "The `deadline` is 500. Write it with its unit"],
    [
      { name: "Books", change, deadline: { days: 30 } },
      "The `deadline` has to be between 1 millisecond and 1 day",
    ],
    [{ name: "Books", change, deadlineMs: 500 }, 'defineStore() has no option "deadlineMs"'],
    [{ name: "Books", change, keptIn: "shelf" }, '`keptIn` is "shelf". Write a function'],
    [{ name: "Books", change, findNotices: [] }, "`findNotices` is a list. Write a function"],
    [{ name: "Books", change, onNotice: {} }, "`onNotice` is an object. Write a function"],
  ])("has an app told what is wrong with %o", (options, message) => {
    const open = () => defineStore(options as unknown as DefineStoreOptions);
    expect(() => defineLimits({ work: concurrency(1) }, { store: open() })).toThrow(message);
  });
});
