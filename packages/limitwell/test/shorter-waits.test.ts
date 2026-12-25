import { describe, expect, it } from "vitest";
import { concurrency, defineLimits, everyone, rate, StoreDown, skip } from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { type Followed, follow, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();

const quiet = { log: () => undefined };
const upTo = (seconds: number) => ({ overLimit: { waitUpTo: { seconds } } });

interface Answer {
  ok: boolean;
  limit?: string;
  retryAfterMs?: number;
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const at = ({ answer, afterMs }: Followed<Answer>) => ({
  answer: answer?.ok ? "in" : answer?.limit,
  afterMs: Math.round(afterMs ?? 0),
});

interface Who {
  readonly slow?: typeof everyone;
  readonly short?: string;
}

/** Where a limiter counts. */
const stores = {
  "in memory": () => undefined,
  "in a shared store": () => new BreakableStore(),
  "in the process, while the store is away": () => {
    const store = new BreakableStore();
    store.network = Network.NO_CONNECTION;
    return store;
  },
};
type Place = keyof typeof stores;
const places = Object.keys(stores) as Place[];
const optionsFor = (store: BreakableStore | undefined) =>
  store === undefined ? quiet : { ...quiet, store };

/** `slow` lets everybody wait for 3 seconds and `short` for half a second. Both are full, and `slow` has room after one. */
async function openBoth(store?: BreakableStore) {
  const limits = defineLimits(
    { slow: concurrency(1, upTo(3)), short: concurrency(1, upTo(0.5)) },
    optionsFor(store),
  );
  const run = (who: Who, ms = 10) =>
    follow<Answer>(limits.run({ slow: skip, short: skip, ...who }, () => sleep(ms)));
  run({ slow: everyone }, SECOND);
  await pass(1);
  return { limits, run };
}
const both = { slow: everyone, short: "ada" } as const;

describe("whoever waits at one limit and may wait less long at another", () => {
  describe.each(places)("%s", (place) => {
    it.each([
      { stands: "first", isBehind: false },
      { stands: "behind another", isBehind: true },
    ])(
      "is refused when the shorter time ends and that limit is full: $stands",
      async ({ isBehind }) => {
        const { run } = await openBoth(stores[place]());
        run({ short: "ada" }, MINUTE);
        if (isBehind) run({ slow: everyone });
        await pass(1);
        const waits = run(both);
        await pass(5 * SECOND);
        expect(at(waits)).toEqual({ answer: "short", afterMs: 500 });
      },
    );

    it.each([
      { stands: "first", isBehind: false, afterMs: 1008 },
      { stands: "behind another", isBehind: true, afterMs: 1018 },
    ])(
      "waits on when that limit has room again by then: $stands",
      async ({ isBehind, afterMs }) => {
        const { run } = await openBoth(stores[place]());
        run({ short: "ada" }, 200);
        if (isBehind) run({ slow: everyone });
        await pass(1);
        const waits = run(both);
        await pass(5 * SECOND);
        expect(at(waits)).toEqual({ answer: "in", afterMs });
      },
    );
  });

  it("is refused at its turn when that limit is full again, since its time there is over", async () => {
    const { run } = await openBoth();
    run({ short: "ada" }, 200);
    await pass(1);
    const waits = run(both);
    await pass(700);
    run({ short: "ada" }, MINUTE);
    await pass(5 * SECOND);
    expect(at(waits)).toEqual({ answer: "short", afterMs: 998 });
  });

  it("hears when that limit has room again, and not when the other one has", async () => {
    const limits = defineLimits(
      { slow: concurrency(1, upTo(3)), short: rate(1, { seconds: 10 }, upTo(0.5)) },
      quiet,
    );
    const run = (
      who: { slow: string | typeof everyone; short: string | typeof skip },
      ms: number,
    ) => follow<Answer>(limits.run(who, () => sleep(ms)));
    run({ slow: everyone, short: "ada" }, MINUTE);
    run({ slow: everyone, short: skip }, 10);
    await pass(1);
    const waits = run({ slow: everyone, short: "ada" }, 10);
    await pass(SECOND);
    expect(at(waits)).toEqual({ answer: "short", afterMs: 500 });
    expect(waits.answer?.retryAfterMs).toBe(9_500);
  });

  it("looks once at the end of each shorter time, and only at limits where it may not wait any more", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      {
        slow: concurrency(1, upTo(3)),
        short: concurrency(1, upTo(0.5)),
        longer: concurrency(1, upTo(1)),
        watched: rate(10, { minutes: 1 }),
      },
      optionsFor(store),
    );
    const looked: string[][] = [];
    const inspect = store.inspect.bind(store);
    store.inspect = (asked) => {
      looked.push(asked.map(({ key }) => key));
      return inspect(asked);
    };
    const held = await limits.hold({ slow: everyone });
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    const waits = follow<Answer>(
      limits.hold({ slow: everyone, short: "ada", longer: "ada", watched: "ada" }),
    );
    await pass(1);
    looked.length = 0;
    await pass(2 * SECOND);
    const own = looked.filter((keys) => !keys.every((key) => key.includes("slow")));
    expect(own.map((keys) => keys.length)).toEqual([1, 2]);
    expect(own.flat().some((key) => key.includes("watched") || key.includes("slow"))).toBe(false);
    if (held.ok) await held.end();
    await pass(1);
    expect(waits.answer).toBeUndefined();
  });

  it.each([
    { what: "all its limits have the same time", short: 3, leaves: false },
    { what: "its caller has left before", short: 0.5, leaves: true },
  ])("asks nothing more when $what", async ({ short, leaves }) => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { slow: concurrency(1, upTo(3)), short: concurrency(1, upTo(short)) },
      optionsFor(store),
    );
    const looked: string[] = [];
    const inspect = store.inspect.bind(store);
    store.inspect = (asked) => {
      looked.push(...asked.map(({ key }) => key));
      return inspect(asked);
    };
    await limits.hold({ slow: everyone });
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    const caller = new AbortController();
    follow(limits.hold(both, { signal: caller.signal }));
    await pass(400);
    if (leaves) caller.abort();
    await pass(4 * SECOND);
    expect(looked.filter((key) => key.includes("short"))).toEqual([]);
  });

  it("gets the answer for its own limits when many look at once, in one question for each limit", async () => {
    const store = new BreakableStore();
    const wait = { overLimit: { waitUpTo: { seconds: 3 }, maxWaiting: { total: 1000 } } };
    const limits = defineLimits(
      { slow: concurrency(1, wait), short: concurrency(1, upTo(0.5)) },
      optionsFor(store),
    );
    const users = Array.from({ length: 230 }, (_, number) => `user-${number}`);
    const isBusy = (user: string) => users.indexOf(user) % 3 === 0;
    await limits.hold({ slow: everyone });
    for (const user of users.filter(isBusy)) await limits.hold({ short: user });
    const looked: string[][] = [];
    const inspect = store.inspect.bind(store);
    store.inspect = (asked) => {
      const own = asked.filter(({ key }) => key.includes("short")).map(({ key }) => key);
      if (own.length > 0) looked.push(own);
      return inspect(asked);
    };
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    store.answersAfterMs = 2;
    const waits = [...users, ...users].map((user) => ({
      user,
      asked: follow<Answer>(limits.hold({ slow: everyone, short: user })),
    }));
    await pass(600);
    const refused = waits.filter(({ asked }) => asked.answer !== undefined);
    expect(refused.map(({ user }) => user)).toEqual([...users, ...users].filter(isBusy));
    expect(refused.every(({ asked }) => at(asked).answer === "short")).toBe(true);
    // The first one asks at once, and all others while that is on its way.
    expect(looked.map((keys) => keys.length)).toEqual([1, 100, 100, 30]);
    expect(new Set(looked.flat()).size).toBe(230);
    expect(at(refused.at(-1)?.asked ?? {}).afterMs).toBe(508);
  });

  it("takes nothing by its look, and whoever stands before it gets in first", async () => {
    const { limits, run } = await openBoth();
    run({ short: "ada" }, 200);
    const before = run({ slow: everyone }, 100);
    await pass(1);
    const waits = run(both, 100);
    await pass(600);
    expect(await limits.inspect({ short: "ada", slow: everyone })).toMatchObject({
      short: { left: 1 },
      slow: { left: 0 },
    });
    await pass(5 * SECOND);
    expect([before, waits].map((one) => at(one).afterMs)).toEqual([1099, 1198]);
  });

  it("is refused too when the store took longer to answer than the shorter time lasts", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      {
        slow: concurrency(1, upTo(3)),
        short: concurrency(1, upTo(0.1)),
        perMinute: rate(10, { minutes: 1 }),
      },
      optionsFor(store),
    );
    await limits.hold({ slow: everyone, short: "ada" });
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    store.answersAfterMs = 200;
    const waits = follow<Answer>(limits.hold({ ...both, perMinute: "ada" }));
    await pass(5 * SECOND);
    expect(at(waits)).toEqual({ answer: "short", afterMs: 401 });
  });

  it("asks nothing when its caller has left while another question is on its way", async () => {
    const store = new BreakableStore();
    const { limits, run } = await openBoth(store);
    run({ slow: everyone });
    await pass(1);
    const looked: string[] = [];
    const inspect = store.inspect.bind(store);
    store.inspect = (asked) => {
      looked.push(...asked.map(({ key }) => key));
      return inspect(asked);
    };
    const caller = new AbortController();
    run(both);
    await pass(1);
    follow(limits.hold({ slow: everyone, short: "bob" }, { signal: caller.signal }));
    await pass(495);
    store.answersAfterMs = 10;
    await pass(6);
    caller.abort();
    await pass(200);
    // Only for the one who stayed.
    expect(looked.filter((key) => key.includes("short"))).toHaveLength(1);
  });

  it("goes by its own question when that is on its way already", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { slow: concurrency(1, upTo(3)), short: concurrency(1, upTo(0.5)) },
      optionsFor(store),
    );
    const slow = await limits.hold({ slow: everyone });
    const short = await limits.hold({ short: "ada" });
    if (!slow.ok || !short.ok) throw new Error("There was room for both");
    const waits = follow<Answer>(limits.hold(both));
    await pass(490);
    store.arrivesAfterMs = { check: 20 };
    void slow.end();
    await pass(15);
    void short.end();
    await pass(SECOND);
    expect(at(waits)).toEqual({ answer: "in", afterMs: 510 });
  });

  it("names the limit that is full for longest when two of them end at the same time", async () => {
    const limits = defineLimits(
      {
        slow: concurrency(1, upTo(3)),
        short: concurrency(1, upTo(0.5)),
        pace: rate(1, { seconds: 10 }, upTo(0.5)),
      },
      quiet,
    );
    await limits.hold({ slow: everyone, short: "ada", pace: "ada" });
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    const waits = follow<Answer>(limits.hold({ slow: everyone, short: "ada", pace: "ada" }));
    await pass(SECOND);
    expect(at(waits)).toEqual({ answer: "pace", afterMs: 500 });
  });

  it("goes by what this process counts, while the store is away and another limit lets everybody through", async () => {
    const store = new BreakableStore();
    store.network = Network.NO_CONNECTION;
    const limits = defineLimits(
      {
        slow: concurrency(1, upTo(3)),
        open: concurrency(1, { ...upTo(0.5), whenStoreDown: StoreDown.ALLOW }),
        short: concurrency(1, upTo(0.5)),
      },
      optionsFor(store),
    );
    const all = { slow: everyone, open: "ada", short: "ada" };
    await limits.hold(all);
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    const waits = follow<Answer>(limits.hold(all));
    await pass(SECOND);
    expect(at(waits)).toEqual({ answer: "short", afterMs: 500 });
  });

  it("gets its own answer when others with the same caller need more, or have another size", async () => {
    let size = 10;
    const store = new BreakableStore();
    const tokens = rate(
      (_: string) => size,
      { seconds: 10 },
      { counts: "tokens", ...upTo(0.5), fallback: 1 },
    );
    const limits = defineLimits({ slow: concurrency(1, upTo(3)), tokens }, optionsFor(store));
    const ask = (user: string, cost: number, now = size) => {
      size = now;
      const who = { slow: everyone, tokens: user };
      return follow<Answer>(limits.hold(who, { cost: { tokens: cost } }));
    };
    void (await limits.take({ tokens: "ada" }, { cost: { tokens: 5 } })).ok;
    await limits.hold({ slow: everyone });
    follow(limits.hold({ slow: everyone }));
    await pass(1);
    // While this one looks, the others come together.
    ask("bob", 1);
    await pass(1);
    const [little, much, raised] = [ask("ada", 2), ask("ada", 6), ask("ada", 6, 12)];
    store.answersAfterMs = 5;
    await pass(600);
    expect([little, much, raised].map((one) => at(one).answer)).toEqual([
      undefined,
      "tokens",
      undefined,
    ]);
  });

  it("goes by the size of now, which may have been raised since it came", async () => {
    let size = 1;
    const limits = defineLimits(
      {
        slow: concurrency(1, upTo(3)),
        short: concurrency((_: string) => size, { ...upTo(0.5), fallback: 1 }),
      },
      quiet,
    );
    const run = (who: Who, ms: number) =>
      follow<Answer>(limits.run({ slow: skip, short: skip, ...who }, () => sleep(ms)));
    run({ slow: everyone }, SECOND);
    run({ short: "ada" }, MINUTE);
    run({ slow: everyone }, 10);
    await pass(1);
    const waits = run(both, 10);
    size = 2;
    await pass(5 * SECOND);
    expect(at(waits).answer).toBe("in");
  });

  it("finds out when the store goes away just then, with what this process holds", async () => {
    const store = new BreakableStore();
    const { run } = await openBoth(store);
    run({ short: "ada" }, MINUTE);
    run({ slow: everyone });
    await pass(1);
    const waits = run(both);
    await pass(400);
    store.network = Network.NO_CONNECTION;
    await pass(5 * SECOND);
    expect(at(waits)).toEqual({ answer: "short", afterMs: 500 });
  });
});
