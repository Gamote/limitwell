import { describe, expect, it, vi } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import {
  Burst,
  concurrency,
  type Decision,
  defineLimits,
  Every,
  everyone,
  failures,
  type LimitActivity,
  memory,
  type Notice,
  OverLimit,
  Override,
  quota,
  rate,
  StoreDown,
  skip,
} from "../src/index.ts";
import type { StoreAnswer, StoreCheck, StoreLimit, StoreLimitAnswer } from "../src/store.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { type Followed, follow, HOUR, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();

const quiet = { log: () => undefined };
const upTo = (seconds: number, perCaller?: number) => ({
  overLimit: {
    waitUpTo: { seconds },
    ...(perCaller === undefined ? {} : { maxWaiting: { perCaller } }),
  },
});

interface Answer {
  ok: boolean;
  reason?: string;
  limit?: string;
  retryAfterMs?: number;
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const tokensUpTo = (seconds: number) => ({ counts: "tokens", ...upTo(seconds) }) as const;
/** For a request that nothing keeps waiting. */
const holdNow = async <Held extends { ok: boolean }>(asked: Promise<Held>) => {
  const held = await asked;
  if (!held.ok) throw new Error("There was room for it");
  return held as Extract<Held, { ok: true }>;
};
/** Who got in, in the order asked, and after how many milliseconds. */
const inAfter = (asked: readonly Followed<Answer>[]) =>
  asked.map(({ answer, afterMs }) => (answer?.ok ? Math.round(afterMs ?? 0) : answer?.reason));

describe("a line at open work", () => {
  function openWork(size: number, seconds = 5, perCaller?: number) {
    const limits = defineLimits({ open: concurrency(size, upTo(seconds, perCaller)) }, quiet);
    const order: string[] = [];
    const start = (name: string, options?: { signal?: AbortSignal }) => {
      const asked = limits.hold({ open: "ada" }, options);
      void asked.then(({ ok }) => ok && order.push(name));
      return asked;
    };
    return { limits, start, order };
  }

  it("goes on at once when a place comes free, in the order of arrival", async () => {
    const { start, order } = openWork(1);
    const first = await start("first");
    const others = ["second", "third", "fourth"].map((name) => start(name));
    await pass(100);
    expect(order).toEqual(["first"]);
    for (const held of [first, ...others]) {
      const work = await held;
      if (!work.ok) throw new Error("It had time to get in");
      await work.end();
    }
    expect(order).toEqual(["first", "second", "third", "fourth"]);
    expect(performance.now()).toBeLessThan(200);
  });

  it("lets go of whoever leaves, and gives its turn to the next", async () => {
    const { limits, start, order } = openWork(1);
    const first = await start("first");
    const leaves = new AbortController();
    const left = start("left", { signal: leaves.signal });
    const next = follow(start("next"));
    await pass(100);
    leaves.abort();
    expect(await left).toMatchObject({ ok: false, reason: "CALLER_LEFT" });
    if (first.ok) await first.end();
    await pass(0);
    expect(next.answer?.ok).toBe(true);
    expect(order).toEqual(["first", "next"]);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(0);
  });

  it("ends for each at its own time", async () => {
    const { start } = openWork(1, 5);
    await start("first");
    const early = follow<Answer>(start("early"));
    await pass(2000);
    const late = follow<Answer>(start("late"));
    await pass(20_000);
    expect([early, late].map(({ answer, afterMs }) => [answer?.reason, afterMs])).toEqual([
      ["OVER_LIMIT", 5000],
      ["OVER_LIMIT", 5000],
    ]);
    // Nobody knows when work ends, so no time is told.
    expect(early.answer).not.toHaveProperty("retryAfterMs");
  });

  it.each([
    [1, undefined, 10],
    [8, undefined, 16],
    [200, undefined, 100],
    [1, 3, 3],
  ])(
    "of a limit of %i, with perCaller %s, takes %i of one caller and refuses the next at once",
    async (size, perCaller, waits) => {
      const { start } = openWork(size, 5, perCaller);
      for (let i = 0; i < size; i++) await start("open");
      const asked = Array.from({ length: waits + 5 }, () => follow<Answer>(start("waits")));
      await pass(0);
      expect(asked.filter(({ answer }) => answer === undefined)).toHaveLength(waits);
      expect(asked.at(-1)?.answer).toMatchObject({
        ok: false,
        reason: "TOO_MANY_WAITING",
        canRetry: true,
      });
    },
  );

  it("takes nobody new while more wait than may, since the limit was lowered", async () => {
    let size = 20;
    const limits = defineLimits(
      { open: concurrency(() => size, { fallback: 1, ...upTo(5) }) },
      quiet,
    );
    const hold = () => follow<Answer>(limits.hold({ open: "ada" }));
    for (let i = 0; i < 50; i++) hold();
    await pass(1);
    size = 5;
    const next = hold();
    await pass(1);
    expect(next.answer).toMatchObject({ ok: false, reason: "TOO_MANY_WAITING" });
  });

  it.each([
    { caller: "ada", waits: 100 },
    { caller: everyone, waits: 1000 },
    // Nobody has to say a total as well.
    { caller: "ada", maxWaiting: { perCaller: 1200 }, waits: 1200 },
    { caller: everyone, maxWaiting: { perCaller: 1200 }, waits: 1200 },
    { caller: everyone, maxWaiting: { total: 1200 }, waits: 1200 },
  ])("takes as many at a rate: $waits of $caller with $maxWaiting", async (given) => {
    const { caller, maxWaiting, waits } = given;
    const pace = { burst: 1, overLimit: { waitUpTo: { hours: 1 }, maxWaiting } };
    const limits = defineLimits({ calls: rate(1, { seconds: 1 }, pace) }, quiet);
    const asked = Array.from({ length: waits + 10 }, () =>
      follow<Answer>(limits.take({ calls: caller })),
    );
    await pass(0);
    expect(asked.filter(({ answer }) => answer === undefined)).toHaveLength(waits);
    expect(asked.at(-1)?.answer).toMatchObject({ ok: false, reason: "TOO_MANY_WAITING" });
  });

  it("takes 1,000 at one limit, of all callers together", async () => {
    const limits = defineLimits({ all: concurrency(1, upTo(5)) }, quiet);
    // One of each caller gets in, and seven would wait.
    const asked = Array.from({ length: 1600 }, (_, i) =>
      follow<Answer>(limits.hold({ all: `caller ${i % 200}` })),
    );
    await pass(0);
    expect(asked.filter(({ answer }) => answer === undefined)).toHaveLength(1000);
  });

  it("takes so many at one limit as the app says, of all callers together", async () => {
    const wait = { waitUpTo: { seconds: 5 }, maxWaiting: { total: 30 } };
    const limits = defineLimits({ all: concurrency(1, { overLimit: wait }) }, quiet);
    const asked = Array.from({ length: 60 }, (_, i) =>
      follow<Answer>(limits.hold({ all: `caller ${i % 20}` })),
    );
    await pass(0);
    expect(asked.filter(({ answer }) => answer === undefined)).toHaveLength(30);
    expect(asked.at(-1)?.answer).toMatchObject({ reason: "TOO_MANY_WAITING", limit: "all" });
  });

  it("ends at its own time also when the store hangs meanwhile", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ open: concurrency(1, upTo(0.3)) }, { store, ...quiet });
    void (await limits.hold({ open: "ada" })).ok;
    const waits = follow<Answer>(limits.hold({ open: "ada" }));
    await pass(100);
    store.network = Network.HANGS;
    await pass(200);
    expect(waits).toMatchObject({ answer: { ok: false, reason: "OVER_LIMIT" }, afterMs: 300 });
  });

  it("lets in as many as the process alone may when the store goes away meanwhile", async () => {
    const store = new BreakableStore();
    const createProcess = () =>
      defineLimits(
        { open: concurrency(2, upTo(60)) },
        { store: store.forOtherProcess(), ...quiet },
      );
    const [here, there] = [createProcess(), createProcess()];
    for (let i = 0; i < 2; i++) void (await there.hold({ open: "ada" })).ok;
    const asked = [1, 2, 3].map(() => follow<Answer>(here.hold({ open: "ada" })));
    await pass(SECOND);
    expect(asked.map(({ answer }) => answer)).toEqual([undefined, undefined, undefined]);
    store.network = Network.NO_CONNECTION;
    await pass(SECOND);
    expect(asked.map(({ answer }) => answer?.ok)).toEqual([true, true, undefined]);
  });

  it("is one for each caller, and many of them are looked at in one call", async () => {
    const store = new BreakableStore();
    const createProcess = () =>
      defineLimits(
        { open: concurrency(1, upTo(60)) },
        { store: store.forOtherProcess(), ...quiet },
      );
    const [here, there] = [createProcess(), createProcess()];
    const callers = Array.from({ length: 300 }, (_, i) => `caller ${i}`);
    const works = await Promise.all(callers.map((open) => there.hold({ open })));
    const asked = callers.map((open) => follow<Answer>(here.hold({ open })));
    const haveGotIn = () => callers.filter((_, i) => asked[i]?.answer?.ok);
    await pass(5 * SECOND);
    const before = store.calls.length;
    await pass(SECOND);
    // Each line is looked at every 250 ms, and 100 of them fit into one call.
    expect(store.calls.length - before).toBeLessThanOrEqual(12);
    const end = async (at: number) => {
      const work = works[at];
      if (work?.ok) await work.end();
    };
    await end(7);
    await pass(300);
    expect(haveGotIn()).toEqual(["caller 7"]);
    for (const at of works.keys()) await end(at);
    await pass(300);
    expect(haveGotIn()).toHaveLength(300);
  });

  it("is gone after a burst, so later ones pass without standing behind anybody", async () => {
    const store = new BreakableStore();
    store.answersAfterMs = 2;
    const limits = defineLimits({ open: concurrency(20, upTo(5)) }, { store, ...quiet });
    const work = () => limits.run({ open: "ada" }, () => sleep(10));
    const burst = Array.from({ length: 50 }, () => follow<Answer>(work()));
    await pass(200);
    expect(burst.every(({ answer }) => answer?.ok)).toBe(true);
    const later: Followed<Answer>[] = [];
    for (let i = 0; i < 100; i++) {
      later.push(follow<Answer>(work()));
      await pass(1);
    }
    await pass(50);
    // Two for the question, ten for the work, and two for telling the store that it has ended.
    expect(new Set(inAfter(later))).toEqual(new Set([14]));
  });

  it("holds nothing at one limit while it waits at another", async () => {
    const limits = defineLimits({ a: concurrency(1, upTo(5)), b: concurrency(1, upTo(5)) }, quiet);
    const first = await limits.hold({ b: "ada" });
    const both = follow(limits.hold({ a: "ada", b: "ada" }));
    await pass(1000);
    expect((await limits.inspect({ a: "ada" })).a?.left).toBe(1);
    if (first.ok) await first.end();
    await pass(0);
    expect(both.answer?.ok).toBe(true);
    expect(await limits.inspect({ a: "ada", b: "ada" })).toMatchObject({
      a: { left: 0 },
      b: { left: 0 },
    });
  });

  it("gives whoever comes from another limit to the front its own time, not that of who stood there", async () => {
    const pace = { burst: Burst.WHOLE_LIMIT, counts: "units", ...upTo(0.9) } as const;
    const limits = defineLimits(
      { calls: rate(10, { seconds: 1 }, pace), open: concurrency(1, upTo(5)) },
      quiet,
    );
    const work = await limits.hold({ open: "ada" });
    const older = follow(limits.hold({ calls: "ada", open: "ada" }, { cost: { units: 1 } }));
    await pass(390);
    for (const units of [10, 7]) follow(limits.take({ calls: "ada" }, { cost: { units } }));
    await pass(10);
    if (work.ok) await work.end();
    await pass(200);
    expect(older.answer?.ok).toBe(true);
    expect(Math.abs((older.afterMs ?? 0) - 490)).toBeLessThan(5);
  });

  it("never stands still when somebody who asked elsewhere first comes to its front", async () => {
    for (let seed = 0; seed < 14; seed++) {
      const limits = defineLimits(
        { a: concurrency(1, upTo(30)), b: concurrency(1, upTo(30)) },
        quiet,
      );
      const asks: { a?: string; b?: string }[] = [
        { a: "x", b: "x" },
        { b: "x" },
        { a: "x" },
        { b: "x", a: "x" },
        { a: "x" },
      ];
      const order = asks.map(
        (_, i) => asks[(i * (1 + (seed % 4)) + seed) % asks.length] ?? { a: "x" },
      );
      const asked = order.map((who, i) =>
        follow(
          limits.run(
            who as { a: string },
            () => new Promise((end) => setTimeout(end, 10 + ((seed * i) % 7))),
          ),
        ),
      );
      await pass(1000);
      expect(
        asked.filter(({ answer }) => !answer?.ok),
        `order ${seed}`,
      ).toEqual([]);
    }
  });

  it("lets more in when the limit was raised while they waited", async () => {
    let size = 1;
    const limits = defineLimits(
      { open: concurrency(() => size, { fallback: 1, ...upTo(5) }) },
      quiet,
    );
    await limits.hold({ open: "ada" });
    const asked = Array.from({ length: 4 }, () => follow<Answer>(limits.hold({ open: "ada" })));
    await pass(300);
    size = 4;
    await pass(300);
    expect(asked.filter(({ answer }) => answer?.ok)).toHaveLength(3);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("no settings");
      },
    ],
    [
      "answers with a promise that rejects",
      async () => {
        throw new Error("no settings");
      },
    ],
    ["gives nothing", () => undefined],
  ])("goes on with the size it has when its function %s meanwhile", async (_, fails) => {
    let size: () => unknown = () => 1;
    const open = concurrency(() => size() as number, { fallback: 5, ...upTo(5) });
    const limits = defineLimits({ open }, quiet);
    const first = await limits.hold({ open: "ada" });
    const second = follow<Answer>(limits.hold({ open: "ada" }));
    await pass(300);
    size = fails;
    await pass(1000);
    expect(second.answer).toBeUndefined();
    if (first.ok) await first.end();
    await pass(300);
    expect(second.answer?.ok).toBe(true);
  });

  it("lets those who wait in at once when their caller comes again with a larger plan", async () => {
    const limits = defineLimits({ open: concurrency({ free: 1, paid: 2 }, upTo(5)) }, quiet);
    const hold = (plan: "free" | "paid") =>
      follow<Answer>(limits.hold({ open: { id: "ada", plan } }));
    const [, waits] = [hold("free"), hold("free")];
    await pass(1);
    hold("paid");
    await pass(1);
    expect(waits?.answer?.ok).toBe(true);
  });

  it("refuses at once whoever no longer fits, since the limit was lowered", async () => {
    let size = 5;
    const limits = defineLimits(
      { credits: concurrency(() => size, { fallback: 5, counts: "credits", ...upTo(5) }) },
      quiet,
    );
    await limits.hold({ credits: "ada" }, { cost: { credits: 5 } });
    const large = follow<Answer>(limits.hold({ credits: "ada" }, { cost: { credits: 4 } }));
    await pass(300);
    size = 3;
    await pass(300);
    expect(large.answer).toMatchObject({ ok: false, reason: "NEVER_FITS" });
  });

  it("lets nobody pass a large one, however little they need and however long it waits", async () => {
    const limits = defineLimits(
      { credits: concurrency(10, { counts: "credits", ...upTo(30, 100) }) },
      quiet,
    );
    const begun: string[] = [];
    const run = (name: string, credits: number, ms: number) => {
      const work = () => {
        begun.push(name);
        return sleep(ms);
      };
      return follow<Answer>(limits.run({ credits: "ada" }, work, { cost: { credits } }));
    };
    // Beside this one there is no room for the large one, but for five small ones.
    run("first", 5, 10 * SECOND);
    await pass(10);
    run("large", 8, 50);
    const names = Array.from({ length: 20 }, (_, i) => `small ${i}`);
    for (const name of names) {
      run(name, 1, 50);
      await pass(400);
    }
    await pass(1900);
    expect(begun).toEqual(["first"]);
    await pass(100);
    expect(begun.slice(0, 4)).toEqual(["first", "large", "small 0", "small 1"]);
    await pass(100);
    expect(begun).toEqual(["first", "large", ...names]);
  });

  it.each([
    { what: "its time is over", leavesAtMs: undefined, afterMs: 5000 },
    { what: "its caller has left", leavesAtMs: 3000, afterMs: 3000 },
  ])(
    "lets those behind a large one that never gets room in at once when $what, and no sooner",
    async ({ leavesAtMs, afterMs }) => {
      const store = new BreakableStore();
      const credits = concurrency(10, { counts: "credits", ...upTo(5) });
      const limits = defineLimits({ credits }, { ...quiet, store });
      const leaves = new AbortController();
      const hold = (cost: number, options = {}) =>
        follow<Answer>(limits.hold({ credits: "ada" }, { cost: { credits: cost }, ...options }));
      hold(5);
      const large = hold(8, { signal: leaves.signal });
      if (leavesAtMs !== undefined) setTimeout(() => leaves.abort(), leavesAtMs);
      await pass(1000);
      const small = [1, 1, 1].map((cost) => hold(cost));
      await pass(5000);
      expect(large.answer?.ok).toBe(false);
      expect(inAfter(small)).toEqual(small.map(() => afterMs - 1000));
    },
  );

  it("keeps the order of arrival for those who come from another line", async () => {
    const limits = defineLimits({ a: concurrency(1, upTo(5)), b: concurrency(1, upTo(5)) }, quiet);
    const [atA, atB] = [await limits.hold({ a: "ada" }), await limits.hold({ b: "ada" })];
    const both = follow<Answer>(limits.hold({ a: "ada", b: "ada" }));
    await pass(10);
    const later = follow<Answer>(limits.hold({ b: "ada" }));
    await pass(10);
    if (atA.ok) await atA.end();
    await pass(10);
    if (atB.ok) await atB.end();
    await pass(10);
    expect([both.answer?.ok, later.answer?.ok]).toEqual([true, undefined]);
  });
});

describe("a line whose store lets the longest wait of all servers go first", () => {
  /** Keeps every place for somebody elsewhere until it is told otherwise, and hears of those who wait. */
  class OrderedStore extends BreakableStore {
    isKeptForOthers = false;
    /** After how long to look again, one for each look. */
    says: number[] = [];
    /** By the name of the call, for how long somebody had waited at each limit, and when. */
    readonly heard: [name: string, waitedMs: (number | undefined)[]][] = [];

    override async check(check: StoreCheck): Promise<StoreAnswer> {
      this.heard.push(["check", waitsIn(check.limits)]);
      if (!this.isKeptForOthers) return super.check(check);
      const answers = await super.inspect(check.limits);
      return { admitted: false, limits: answers.map(keepBackFrom(check.limits)) };
    }

    override async inspect(limits: readonly StoreLimit[]): Promise<readonly StoreLimitAnswer[]> {
      this.heard.push(["look", waitsIn(limits)]);
      const lookAgainMs = this.says.shift();
      const seen = await super.inspect(limits);
      const answers = this.isKeptForOthers ? seen.map(keepBackFrom(limits)) : seen;
      return answers.map((one) => (lookAgainMs === undefined ? one : { ...one, lookAgainMs }));
    }
  }
  const waitsIn = (limits: readonly StoreLimit[]) => limits.map(({ waitedMs }) => waitedMs);
  /** Nobody gives way who says nothing of a wait. */
  const keepBackFrom =
    (limits: readonly StoreLimit[]) =>
    (answer: StoreLimitAnswer, at: number): StoreLimitAnswer => {
      if (limits[at]?.waitedMs === undefined) return answer;
      const { waitMs: _, ...kept } = answer;
      return { ...kept, room: false, left: 0 };
    };

  it("tells it how long the first one has waited, and nothing where nobody can wait", async () => {
    const store = new OrderedStore();
    const limits = defineLimits(
      {
        open: concurrency(1, upTo(60)),
        other: concurrency(9),
        watched: concurrency(1, { overLimit: OverLimit.LOG_ONLY }),
        calls: rate(9, { hours: 1 }, upTo(60)),
      },
      { store, ...quiet },
    );
    const who = { open: "ada", other: "ada", watched: "ada", calls: "ada" };
    const first = await holdNow(limits.hold(who));
    const second = follow<Answer>(limits.hold(who));
    await pass(30);
    follow<Answer>(limits.hold(who));
    await pass(70);
    await limits.inspect(who);
    await first.end();
    await pass(0);
    expect(second.answer?.ok).toBe(true);
    const NOBODY = undefined;
    expect(store.heard).toEqual([
      ["check", [0, NOBODY, NOBODY, NOBODY]],
      ["check", [0, NOBODY, NOBODY, NOBODY]],
      // The third one, before it stands behind the second.
      ["look", [0, NOBODY, NOBODY, NOBODY]],
      ["look", [50]],
      ["look", [0, NOBODY, NOBODY, NOBODY]],
      ["check", [100, NOBODY, NOBODY, NOBODY]],
    ]);
  });

  it("hears since when a request is there that asks for this only later", async () => {
    const store = new OrderedStore();
    const limits = defineLimits(
      { calls: rate(9, { hours: 1 }), open: concurrency(1, upTo(60)) },
      { store, ...quiet },
    );
    void (await limits.hold({ open: "ada" })).ok;
    const by = { signal: new AbortController().signal, route: "GET /" };
    const held = await adapterOf(limits).hold({ calls: "ada" }, by);
    if (!held.ok) throw new Error("There is room");
    await pass(100);
    follow(adapterOf(limits).hold({ open: "ada" }, { ...by, holding: [held] }));
    await pass(50);
    expect(store.heard.at(-1)).toEqual(["look", [150]]);
  });

  it("doesn't refuse whose shorter time ends while a free place is kept for somebody elsewhere", async () => {
    const store = new OrderedStore();
    const limits = defineLimits(
      { long: concurrency(1, upTo(60)), short: concurrency(1, upTo(0.5)) },
      { store, ...quiet },
    );
    const [atLong, atShort] = [
      await holdNow(limits.hold({ long: "ada" })),
      await holdNow(limits.hold({ short: "ada" })),
    ];
    const both = follow<Answer>(limits.hold({ long: "ada", short: "ada" }));
    await pass(400);
    await atShort.end();
    store.isKeptForOthers = true;
    await pass(200);
    expect(both.answer).toBe(undefined);
    store.isKeptForOthers = false;
    await atLong.end();
    await pass(300);
    expect(both.answer?.ok).toBe(true);
  });

  it("hears nothing of a wait where it only watches, or from somebody new who came a while ago", async () => {
    const store = new OrderedStore();
    let override: Override | undefined;
    const limits = defineLimits(
      {
        calls: rate(9, { hours: 1 }),
        open: concurrency(1, upTo(60)),
        plans: concurrency({ free: 1 }, upTo(60)),
      },
      { store, override: () => override, ...quiet },
    );
    const { signal } = new AbortController();
    const held = await adapterOf(limits).hold({ calls: "ada" }, { signal, route: "GET /" });
    if (!held.ok) throw new Error("There is room");
    await pass(100);
    void (
      await adapterOf(limits).hold({ open: "ada" }, { signal, route: "GET /", holding: [held] })
    ).ok;
    override = Override.LOG_ONLY;
    void (await limits.hold({ open: "ada", plans: { id: "ada", plan: "free" } })).ok;
    expect(store.heard).toEqual([
      ["check", [undefined]],
      ["check", [0]],
      ["check", [undefined, undefined]],
    ]);
  });

  it.each([
    { says: [], looks: [50, 150, 350, 600, 850] },
    { says: [80, 80, 300, 80, 400], looks: [50, 130, 210, 510, 590, 990, 1090] },
    { says: [300], looks: [50, 350, 450, 650, 900] },
    // As soon and as late as the limiter itself looks, whatever a store says.
    { says: [0, 1], looks: [50, 100, 150, 250, 450, 700, 950] },
    { says: [1e300], looks: [50, 1050] },
  ])(
    "looks again when it says so, and at its own pace when it says nothing: $says",
    async ({ says, looks }) => {
      const store = new OrderedStore();
      store.says = [...says];
      const limits = defineLimits({ open: concurrency(1, upTo(60)) }, { store, ...quiet });
      void (await limits.hold({ open: "ada" })).ok;
      follow<Answer>(limits.hold({ open: "ada" }));
      await pass(1099);
      const waited = store.heard.filter(([name]) => name === "look").flatMap(([, waits]) => waits);
      expect(waited).toEqual(looks);
    },
  );

  it("holds somebody new whom it keeps back, and lets them in soon after", async () => {
    const store = new OrderedStore();
    store.isKeptForOthers = true;
    store.says = Array.from({ length: 50 }, () => 100);
    const limits = defineLimits({ open: concurrency(5, upTo(60)) }, { store, ...quiet });
    const asked = [1, 2, 3].map(() => follow<Answer>(limits.hold({ open: "ada" })));
    await pass(SECOND);
    expect(asked.map(({ answer }) => answer)).toEqual([undefined, undefined, undefined]);
    store.isKeptForOthers = false;
    await pass(100);
    expect(asked.map(({ answer }) => answer?.ok)).toEqual([true, true, true]);
  });
});

describe("a line at a rate", () => {
  it.each([
    { waitMs: 1000, first: [0, "OVER_LIMIT"], second: [0, "OVER_LIMIT"] },
    { waitMs: 1000.9, first: [0, "OVER_LIMIT"], second: [0, "OVER_LIMIT"] },
    { waitMs: 1001, first: [1000, undefined], second: [0, "OVER_LIMIT"] },
    { waitMs: 2000.9, first: [1000, undefined], second: [0, "OVER_LIMIT"] },
    { waitMs: 2001, first: [1000, undefined], second: [2000, undefined] },
  ])(
    "refuses at once whose turn comes only in the last millisecond of a wait of $waitMs ms",
    async ({ waitMs, first, second }) => {
      const overLimit = { waitUpTo: { milliseconds: waitMs } };
      const { take } = defineLimits({ calls: rate(1, { seconds: 1 }, { overLimit }) }, quiet);
      await take({ calls: "ada" });
      const waiting = [1, 2].map(() => follow<Answer>(take({ calls: "ada" })));
      await pass(3 * SECOND);
      const seen = waiting.map(({ answer, afterMs }) => [afterMs, answer?.reason]);
      expect(seen).toEqual([first, second]);
    },
  );

  it("refuses whoever waits as soon as their turn moves into the last millisecond of the wait", async () => {
    const store = new BreakableStore();
    const calls = rate(1, { seconds: 1 }, { overLimit: { waitUpTo: { seconds: 2 } } });
    const [here, there] = [1, 2].map(() =>
      defineLimits({ calls }, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    void (await here.take({ calls: "ada" })).ok;
    const waits = follow<Answer>(here.take({ calls: "ada" }));
    await pass(500);
    await there.pause({ calls: "ada" }, { milliseconds: 1499.5 });
    await pass(2 * SECOND);
    expect([waits.afterMs, waits.answer?.reason]).toEqual([1000, "OVER_LIMIT"]);
  });

  it("lets each in at its own time, and refuses at once whoever would wait in vain", async () => {
    const limits = defineLimits({ calls: rate(2, { seconds: 1 }, upTo(2.5)) }, quiet);
    const asked = Array.from({ length: 8 }, () => follow<Answer>(limits.take({ calls: "ada" })));
    await pass(0);
    expect(asked.slice(6).map(({ answer }) => answer)).toEqual([
      expect.objectContaining({
        ok: false,
        reason: "OVER_LIMIT",
        retryAfterMs: expect.closeTo(3000, -1),
      }),
      expect.objectContaining({ ok: false, reason: "OVER_LIMIT" }),
    ]);
    await pass(3000);
    const after = inAfter(asked).slice(0, 6) as number[];
    expect(after.map((ms) => Math.floor(ms / 1000))).toEqual([0, 0, 1, 1, 2, 2]);
  });

  it("lets the next one in at its own time when the one in front leaves", async () => {
    const limits = defineLimits(
      { tokens: rate(10, { seconds: 3 }, { counts: "tokens", ...upTo(30) }) },
      quiet,
    );
    const ask = (tokens: number, signal?: AbortSignal) =>
      follow<Answer>(
        limits.take({ tokens: "ada" }, { cost: { tokens }, ...(signal ? { signal } : {}) }),
      );
    ask(5);
    await pass(2500);
    ask(5);
    // The first one waits for both to be over, the second one only for the older.
    const leaves = new AbortController();
    ask(6, leaves.signal);
    await pass(10);
    const next = ask(1);
    await pass(90);
    leaves.abort();
    await pass(1000);
    expect(next.afterMs).toBeCloseTo(490, -2);
  });

  it("doesn't let the one in front wait for the room of somebody behind it", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { calls: rate(2, { seconds: 1 }, { counts: "calls", ...upTo(5) }) },
      { store, ...quiet },
    );
    const ask = (calls: number) =>
      follow<Answer>(limits.take({ calls: "ada" }, { cost: { calls } }));
    ask(1);
    await pass(500);
    ask(1);
    await pass(490);
    // Both ask before either has its answer, and the second answer comes in the moment in which the first may pass.
    store.answersAfterMs = 5;
    const front = ask(1);
    await pass(1);
    store.answersAfterMs = 15;
    const behind = ask(2);
    await pass(3000);
    expect(front.afterMs).toBeLessThan(40);
    expect(behind.answer?.ok).toBe(true);
  });

  it("goes on in time also after somebody who cost more than there was", async () => {
    const limits = defineLimits({ calls: rate(5, { seconds: 3 }, tokensUpTo(15)) }, quiet);
    const ask = (tokens: number) => limits.hold({ calls: "ada" }, { cost: { tokens } });
    const large = await holdNow(ask(1));
    large.setCost({ tokens: 7 });
    await large.end();
    const asked = [ask(1), ask(3)].map((one) => follow<Answer>(one));
    await pass(5 * SECOND);
    expect(inAfter(asked)).toEqual([3000, 3600]);
  });

  it("keeps nobody waiting for somebody who has given up", async () => {
    const limits = defineLimits({ calls: rate(5, { seconds: 10 }, tokensUpTo(15)) }, quiet);
    const ask = (tokens: number, signal?: AbortSignal) =>
      follow<Answer>(
        limits.take({ calls: "ada" }, { cost: { tokens }, ...(signal ? { signal } : {}) }),
      );
    ask(1);
    const leaves = new AbortController();
    ask(5, leaves.signal);
    await pass(1);
    leaves.abort();
    await pass(1);
    const next = ask(1);
    await pass(1);
    expect(next.answer?.ok).toBe(true);
  });

  it("goes on evenly at a pace", async () => {
    const pace = { burst: Burst.WHOLE_LIMIT, ...upTo(1) };
    const limits = defineLimits({ calls: rate(10, { seconds: 1 }, pace) }, quiet);
    const asked = Array.from({ length: 25 }, () => follow<Answer>(limits.take({ calls: "ada" })));
    await pass(2000);
    const waited = inAfter(asked).filter((ms) => typeof ms === "number");
    expect(waited.slice(0, 10).every((ms) => ms === 0)).toBe(true);
    const later = waited.slice(10);
    expect(later.length).toBeGreaterThanOrEqual(9);
    for (const [i, ms] of later.entries())
      expect(Math.abs(ms - (i + 1) * 100)).toBeLessThanOrEqual(12);
  });

  it("goes on in time also after the clock of the store was set back", async () => {
    const pace = { burst: 1, ...upTo(30) };
    const limits = defineLimits({ calls: rate(5, { seconds: 15 }, pace) }, quiet);
    const asked = [1, 2, 3].map(() => follow<Answer>(limits.take({ calls: "ada" })));
    await pass(1 * SECOND);
    vi.setSystemTime(Date.now() - HOUR);
    await pass(30 * SECOND);
    const [first, second, third] = inAfter(asked);
    expect(first).toBe(0);
    // What was used is used from the moment on when somebody saw that the clock went back, which takes up to a second.
    expect(second).toBeLessThanOrEqual(5 * SECOND);
    expect(third).toBeLessThanOrEqual(8 * SECOND);
  });

  it("knows who fits beside whom", async () => {
    const limits = defineLimits(
      {
        tokens: rate(
          100,
          { minutes: 1 },
          { counts: "tokens", overLimit: { waitUpTo: { minutes: 2.5 } } },
        ),
      },
      quiet,
    );
    const ask = (tokens: number) =>
      follow<Answer>(limits.take({ tokens: "ada" }, { cost: { tokens } }));
    void (await limits.take({ tokens: "ada" }, { cost: { tokens: 100 } })).ok;
    const [first, small, third] = [ask(89), ask(20), ask(89)] as const;
    await pass(0);
    // Beside 89 there is no room for 20, and beside 20 none for 89: that one would need a third minute.
    expect(third.answer).toMatchObject({ ok: false, retryAfterMs: expect.closeTo(3 * MINUTE, -2) });
    await pass(2 * MINUTE + 10);
    expect(inAfter([first, small])).toEqual([
      expect.closeTo(MINUTE, -2),
      expect.closeTo(2 * MINUTE, -2),
    ]);
  });

  it("asks the store about as often as requests get in, however many wait", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { calls: rate(100, { seconds: 1 }, upTo(20)) },
      { store, ...quiet },
    );
    const asked = Array.from({ length: 1000 }, () =>
      follow<Answer>(limits.take({ calls: everyone })),
    );
    await pass(20 * SECOND);
    expect(asked.filter(({ answer }) => answer?.ok)).toHaveLength(1000);
    // Each of them when it comes, and the 900 who have to wait once more.
    expect(store.calls.length).toBeLessThanOrEqual(1900);
  });

  it("asks no more often when many have given up meanwhile", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ calls: rate(5, { seconds: 1 }, upTo(20)) }, { store, ...quiet });
    const leaving = new AbortController();
    for (let i = 0; i < 25; i++)
      follow(limits.take({ calls: "ada" }, i < 15 ? undefined : { signal: leaving.signal }));
    await pass(500);
    leaving.abort();
    await pass(1);
    const before = store.calls.length;
    await pass(SECOND);
    expect(store.calls.length - before).toBe(5);
  });

  it("lets the next one in at once for whom the limit was raised meanwhile", async () => {
    let size = 5;
    const pace = { burst: Burst.WHOLE_LIMIT, fallback: 1, ...upTo(5) };
    const limits = defineLimits({ calls: rate(() => size, { seconds: 1 }, pace) }, quiet);
    const ask = () => follow<Answer>(limits.take({ calls: "ada" }));
    for (let i = 0; i < 5; i++) ask();
    const before = ask();
    await pass(10);
    size = 7;
    const after = ask();
    await pass(210);
    expect([before.answer?.ok, after.answer?.ok]).toEqual([true, true]);
  });

  it("lets all of them ask together for whom there is room", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ calls: rate(50, { seconds: 1 }, upTo(20)) }, { store, ...quiet });
    store.answersAfterMs = 10;
    const asked = Array.from({ length: 100 }, () => follow<Answer>(limits.take({ calls: "ada" })));
    await pass(1100);
    expect(asked.filter(({ answer }) => answer?.ok)).toHaveLength(100);
  });

  it("keeps a small one behind a large one while there is room only for the small one", async () => {
    const limits = defineLimits(
      { tokens: rate(100, { seconds: 10 }, { counts: "tokens", ...upTo(30) }) },
      quiet,
    );
    const ask = (tokens: number) =>
      follow<Answer>(limits.take({ tokens: "ada" }, { cost: { tokens } }));
    ask(60);
    await pass(5000);
    ask(40);
    await pass(10);
    const first = ask(50);
    await pass(10);
    const [large, small] = [ask(50), ask(5)];
    await pass(5000);
    expect([first, large, small].map(({ answer }) => answer?.ok)).toEqual([
      true,
      undefined,
      undefined,
    ]);
    await pass(10_000);
    expect([large, small].map(({ answer }) => answer?.ok)).toEqual([true, true]);
  });

  it.each([
    ["a cost turns out lower", "SETS_COST"],
    ["the count is reset", "RESETS"],
    ["the override lets go of all limits, and another request has read that", "OVERRIDES"],
    ["the store goes away, and another request has found that out", "BREAKS_STORE"],
  ])("goes on at once when %s", async (_, what) => {
    const store = new BreakableStore();
    let override: Override | undefined;
    const limits = defineLimits(
      {
        tokens: rate(
          100,
          { hours: 1 },
          { counts: "tokens", overLimit: { waitUpTo: { hours: 2 } } },
        ),
      },
      { store, override: () => override, ...quiet },
    );
    const call = await limits.hold({ tokens: "ada" }, { cost: { tokens: 100 } });
    const waits = follow<Answer>(limits.take({ tokens: "ada" }, { cost: { tokens: 50 } }));
    await pass(SECOND);
    expect(waits.answer).toBeUndefined();
    if (what === "SETS_COST" && call.ok) {
      call.setCost({ tokens: 10 });
      await call.end();
    } else if (what === "RESETS") await limits.reset({ tokens: "ada" });
    else if (what === "OVERRIDES") override = Override.OFF;
    else store.network = Network.NO_CONNECTION;
    if (what === "OVERRIDES" || what === "BREAKS_STORE")
      void (await limits.take({ tokens: "bob" }, { cost: { tokens: 1 } })).ok;
    await pass(0);
    expect(waits.answer?.ok).toBe(true);
  });

  it.each([Override.LOG_ONLY, Override.OFF])(
    "lets in whoever comes in the moment in which the override says %s, also when the line is full",
    async (said) => {
      let override: Override | undefined;
      const limits = defineLimits(
        { open: concurrency(1, upTo(60, 1)) },
        { override: () => override, ...quiet },
      );
      const hold = () => follow<Answer>(limits.hold({ open: "ada" }));
      hold();
      await pass(1);
      const waits = hold();
      await pass(1);
      override = said;
      const comes = hold();
      await pass(1);
      expect([waits, comes].map(({ answer }) => answer?.ok)).toEqual([true, true]);
    },
  );

  it("notices within a second that the override lets go of all limits, also when nobody else asks", async () => {
    let override: Override | undefined;
    const limits = defineLimits(
      { calls: rate(1, { hours: 1 }, { overLimit: { waitUpTo: { hours: 2 } } }) },
      { override: () => override, ...quiet },
    );
    void (await limits.take({ calls: "ada" })).ok;
    const waits = follow<Answer>(limits.take({ calls: "ada" }));
    await pass(100);
    override = Override.OFF;
    await pass(SECOND + 10);
    expect(waits.answer?.ok).toBe(true);
  });

  it("asks again when something was given back while its first answer was on the way", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { calls: rate(1, { hours: 1 }, { overLimit: { waitUpTo: { hours: 2 } } }) },
      { store, ...quiet },
    );
    void (await limits.take({ calls: "ada" })).ok;
    store.answersAfterMs = 10;
    const waits = follow<Answer>(limits.take({ calls: "ada" }));
    await pass(5);
    store.answersAfterMs = 0;
    await limits.reset({ calls: "ada" });
    expect(waits.answer).toBeUndefined();
    await pass(10);
    expect(waits.answer?.ok).toBe(true);
  });

  it("asks again for each of two whose answers are older than what was given back", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { calls: rate(2, { hours: 1 }, { overLimit: { waitUpTo: { hours: 2 } } }) },
      { store, ...quiet },
    );
    for (let i = 0; i < 2; i++) void (await limits.take({ calls: "ada" })).ok;
    const waits = [5, 10].map((ms) => {
      store.answersAfterMs = ms;
      return follow<Answer>(limits.take({ calls: "ada" }));
    });
    await pass(7);
    store.answersAfterMs = 0;
    await limits.reset({ calls: "ada" });
    await pass(5);
    expect(waits.map(({ answer }) => answer?.ok)).toEqual([true, true]);
  });

  it("lets them pass one after the other after a pause, and refuses at once whoever would come too late", async () => {
    const limits = defineLimits({ calls: rate(10, { seconds: 10 }, upTo(7.5)) }, quiet);
    await limits.pause({ calls: "ada" }, { seconds: 5 });
    const asked = Array.from({ length: 4 }, () => follow<Answer>(limits.take({ calls: "ada" })));
    await pass(1);
    expect(asked[3]?.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    expect(asked[3]?.answer?.retryAfterMs).toBeCloseTo(8000, -2);
    await pass(8 * SECOND);
    const after = inAfter(asked).slice(0, 3) as number[];
    expect(after.map((ms) => Math.floor(ms / 1000))).toEqual([5, 6, 7]);
  });

  it("lets the second one pass at the pace after a pause that ends before the line is looked at", async () => {
    const calls = rate(10, { seconds: 4 }, tokensUpTo(5));
    const limits = defineLimits({ calls }, { store: new BreakableStore(), ...quiet });
    await limits.pause({ calls: "ada" }, { milliseconds: 500 });
    const asked = [3, 1].map((tokens) =>
      follow<Answer>(limits.take({ calls: "ada" }, { cost: { tokens } })),
    );
    await pass(2 * SECOND);
    expect(inAfter(asked)).toEqual([500, 900]);
  });

  it("refuses at once whoever comes too late after a pause behind those of another process", async () => {
    const store = new BreakableStore();
    const [here, there] = [1, 2].map(() =>
      defineLimits(
        { calls: rate(5, { seconds: 3 }, upTo(1)) },
        { store: store.forOtherProcess(), ...quiet },
      ),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    await here.pause({ calls: "ada" }, { milliseconds: 100 });
    await pass(40);
    for (const app of [here, there, here]) void app.take({ calls: "ada" });
    await pass(290);
    const late = follow<Answer>(here.take({ calls: "ada" }));
    await pass(1);
    // One passes every 600 ms after the pause, and three stand ahead.
    expect(late.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    expect(late.answer?.retryAfterMs).toBeCloseTo(1570, -1);
  });

  it("notices within a second what another process has given back", async () => {
    const store = new BreakableStore();
    const [here, there] = [1, 2].map(() =>
      defineLimits(
        { calls: rate(1, { hours: 1 }, { overLimit: { waitUpTo: { hours: 2 } } }) },
        { store: store.forOtherProcess(), ...quiet },
      ),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    void (await there.take({ calls: "ada" })).ok;
    const waits = follow<Answer>(here.take({ calls: "ada" }));
    await pass(SECOND);
    await there.reset({ calls: "ada" });
    await pass(SECOND + 10);
    expect(waits.answer?.ok).toBe(true);
  });

  it.each([
    { come: "together", over: "memory", apartMs: 0 },
    { come: "one after the other", over: "memory", apartMs: 3 },
    { come: "together", over: "a shared store", apartMs: 0 },
    { come: "one after the other", over: "a shared store", apartMs: 3 },
  ])(
    "tells whoever finds it full when all who wait have got in: $come, over $over",
    async ({ over, apartMs }) => {
      const store = over === "memory" ? memory() : new BreakableStore();
      if (store instanceof BreakableStore) store.answersAfterMs = 2;
      const overLimit = { waitUpTo: { minutes: 1 }, maxWaiting: { perCaller: 20 } };
      const limits = defineLimits(
        { calls: rate(5, { seconds: 1 }, { overLimit }) },
        { ...quiet, store },
      );
      const asked: Followed<Answer>[] = [];
      for (let i = 0; i < 26; i++) {
        asked.push(follow<Answer>(limits.take({ calls: "ada" })));
        await pass(apartMs);
      }
      await pass(5);
      const refused = asked.at(-1)?.answer;
      expect(refused).toMatchObject({ reason: "TOO_MANY_WAITING", limit: "calls" });
      expect(refused?.retryAfterMs).toBeCloseTo(5000, -3);
      await pass(refused?.retryAfterMs ?? 0);
      const again = follow<Answer>(limits.take({ calls: "ada" }));
      // Each answer of the store is on its way for a moment.
      await pass(50);
      expect(again.answer?.ok).toBe(true);
    },
  );

  it("is looked at in its own time, whatever other lines wait for", async () => {
    const store = new BreakableStore();
    const [here, there] = [1, 2].map(() =>
      defineLimits(
        {
          calls: rate(1, { hours: 1 }, { overLimit: { waitUpTo: { hours: 2 } } }),
          open: concurrency(1, upTo(30)),
        },
        { store: store.forOtherProcess(), ...quiet },
      ),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const looksAtCalls: number[] = [];
    const inspect = store.inspect.bind(store);
    store.inspect = (asked) => {
      if (asked.some(({ key }) => key.includes("calls"))) looksAtCalls.push(performance.now());
      return inspect(asked);
    };
    void (await here.take({ calls: "ada" })).ok;
    const [bob, cy] = [
      await holdNow(there.hold({ open: "bob" })),
      await holdNow(there.hold({ open: "cy" })),
    ];
    const from = performance.now();
    follow(here.take({ calls: "ada" }));
    // Those at open work are looked at after 50 ms, each since it came, and the rate only once a second.
    const waits = [follow<Answer>(here.hold({ open: "bob" }))];
    await pass(30);
    waits.push(follow<Answer>(here.hold({ open: "cy" })));
    await pass(1);
    for (const work of [bob, cy]) void work.end();
    await pass(4 * SECOND);
    expect(inAfter(waits)).toEqual([50, 50]);
    expect(looksAtCalls.map((at) => Math.round(at - from))).toEqual([1000, 2000, 3000, 4000]);
  });

  it("goes by nothing that was found before something was given back", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ calls: rate(1, { seconds: 10 }, upTo(15)) }, { store, ...quiet });
    const ask = () => follow<Answer>(limits.take({ calls: "ada" }));
    ask();
    await pass(1);
    const waits = ask();
    await pass(998);
    // The look after a second is answered 10 ms later, with what held before.
    store.answersAfterMs = 10;
    await pass(3);
    store.answersAfterMs = 1;
    void limits.reset({ calls: "ada" });
    await pass(1);
    store.answersAfterMs = 10;
    await pass(10);
    // By that answer this one would have to wait for 19 seconds, and by the next one for 10.
    const comes = ask();
    await pass(20);
    expect(waits.answer?.ok).toBe(true);
    await pass(10 * SECOND);
    expect(comes.answer?.ok).toBe(true);
  });

  it("puts a new one behind those who wait, also when it would fit", async () => {
    const limits = defineLimits(
      { tokens: rate(100, { seconds: 10 }, { counts: "tokens", ...upTo(30) }) },
      quiet,
    );
    const ask = (tokens: number) =>
      follow<Answer>(limits.take({ tokens: "ada" }, { cost: { tokens } }));
    ask(90);
    const large = ask(50);
    await pass(10);
    const small = ask(5);
    await pass(10);
    expect(small.answer).toBeUndefined();
    await pass(11 * SECOND);
    expect(large.answer?.ok).toBe(true);
    expect(small.answer?.ok).toBe(true);
  });
});

describe("limits that wait beside others", () => {
  it("refuse at once whoever would wait in vain at one of them, and nobody waits on when a time is over", async () => {
    const limits = defineLimits(
      {
        soon: rate(1, { seconds: 1 }, upTo(2)),
        late: rate(1, { seconds: 10 }, upTo(5)),
        open: concurrency(1, upTo(5)),
        briefly: concurrency(1, upTo(1)),
      },
      quiet,
    );
    void (await limits.take({ soon: "ada", late: "ada" })).ok;
    await limits.hold({ open: "ada", briefly: "ada" });
    const inVain = follow<Answer>(limits.take({ soon: "ada", late: "ada" }));
    const brief = follow<Answer>(limits.hold({ open: "ada", briefly: "ada" }));
    await pass(0);
    expect(inVain.answer).toMatchObject({ ok: false, limit: "late" });
    await pass(10 * SECOND);
    expect(brief).toMatchObject({ answer: { ok: false }, afterMs: SECOND });
  });

  it.each([
    {
      soon: "has room in time",
      limit: concurrency(1, upTo(1)),
      isTaken: [500],
      expected: { ok: true },
      afterMs: 3001,
    },
    {
      soon: "is full for longer",
      limit: concurrency(1, upTo(1)),
      isTaken: [1500],
      expected: { limit: "soon" },
      afterMs: 1000,
    },
    {
      soon: "is full again when its time is over",
      limit: concurrency(1, upTo(1)),
      isTaken: [500, 400, 600],
      expected: { limit: "soon" },
      afterMs: 1000,
    },
    {
      soon: "is full again when the other one has room",
      limit: concurrency(1, upTo(1)),
      isTaken: [500, 2000, 1000],
      expected: { limit: "soon" },
      afterMs: 3000,
    },
    {
      soon: "is a rate that has room in time",
      limit: rate(2, { seconds: 1 }, { burst: 1, ...upTo(1) }),
      isTaken: [0],
      expected: { ok: true },
      afterMs: 3001,
    },
    {
      soon: "is a rate that has room too late",
      limit: rate(1, { seconds: 2 }, upTo(1)),
      isTaken: [0],
      expected: { limit: "soon", retryAfterMs: 2001 },
      afterMs: 0,
    },
    {
      soon: "lets nobody wait",
      limit: rate(1, { seconds: 2 }),
      isTaken: [0],
      expected: { limit: "soon", retryAfterMs: 2001 },
      afterMs: 0,
    },
    {
      soon: "lets nobody wait, and nobody knows when it has room",
      limit: concurrency(1),
      isTaken: [500],
      expected: { limit: "soon" },
      afterMs: 0,
    },
  ])(
    "each keep somebody for a time of their own, when the one that allows less $soon",
    async (row) => {
      const [first = 0, pause, again = 0] = row.isTaken;
      for (const names of [
        ["late", "soon"],
        ["soon", "late"],
      ]) {
        const late = rate(1, { seconds: 3 }, upTo(5));
        const limits = defineLimits({ late, soon: row.limit }, quiet);
        const both = Object.fromEntries(names.map((name) => [name, "ada"]));
        const ask = (who: Record<string, string>, workMs: number) =>
          follow<Answer>(limits.run(who as never, () => sleep(workMs)));
        ask(both, first);
        await pass(0);
        const waits = ask(both, 0);
        if (pause !== undefined) {
          await pass(first + pause);
          ask({ soon: "ada" }, again);
        }
        await pass(10 * SECOND);
        expect(waits.answer).toMatchObject(row.expected);
        expect(waits.afterMs).toBe(row.afterMs);
      }
    },
  );

  it.each([
    { soon: "lets nobody wait", limit: rate(1, { seconds: 2 }) },
    { soon: "has room too late", limit: rate(1, { seconds: 2 }, upTo(1)) },
  ])(
    "let in whoever comes back as told as early as whoever could have waited, when one $soon",
    async ({ limit }) => {
      const late = rate(1, { seconds: 3 }, upTo(5));
      const limits = defineLimits({ late, soon: limit }, quiet);
      const take = () => follow<Answer>(limits.take({ late: "ada", soon: "ada" }));
      const beganAt = performance.now();
      take();
      await pass(0);
      const refused = take();
      await pass(0);
      expect(refused.answer).toMatchObject({ limit: "soon", retryAfterMs: 2001 });
      await pass(2001);
      const cameBackAfterMs = performance.now() - beganAt;
      const again = take();
      await pass(10 * SECOND);
      expect(again.answer?.ok).toBe(true);
      // When `late` has room.
      expect(cameBackAfterMs + (again.afterMs ?? 0)).toBe(3 * SECOND);
    },
  );

  it("let everybody in a long line wait as long as the limit of that line allows", async () => {
    const limits = defineLimits(
      {
        shared: rate(60, { minutes: 1 }, { burst: 1, ...upTo(4.5) }),
        own: concurrency(1, upTo(1)),
      },
      quiet,
    );
    const users = ["ada", "bob", "cy", "dan", "eve", "fay"];
    void (await limits.take({ shared: everyone })).ok;
    for (const user of users) follow(limits.run({ own: user }, () => sleep(500)));
    await pass(0);
    const asked = users.map((user) =>
      follow<Answer>(limits.run({ shared: everyone, own: user }, () => undefined)),
    );
    await pass(0);
    expect(asked.map(({ answer }) => answer?.retryAfterMs)).toEqual([
      ...Array(4).fill(undefined),
      5001,
      5001,
    ]);
    await pass(10 * SECOND);
    expect(inAfter(asked).slice(0, 4)).toEqual([1000, 2000, 3000, 4000]);
  });

  it.each(["ada", "bob"])(
    "let nobody wait for one of three longer than it allows: %s",
    async (user) => {
      const [long, short] = [concurrency(1, upTo(5)), concurrency(1, upTo(1))];
      const limits = defineLimits({ model: long, provider: short, perUser: long }, quiet);
      const all = { model: everyone, provider: everyone };
      await limits.hold({ ...all, perUser: "ada" });
      const waits = follow<Answer>(limits.hold({ ...all, perUser: user }));
      await pass(10 * SECOND);
      expect(waits).toMatchObject({ answer: { ok: false }, afterMs: SECOND });
    },
  );

  it("don't keep anybody waiting whom another limit refuses at once", async () => {
    const limits = defineLimits(
      { open: concurrency(1, upTo(5)), perUser: rate(2, { minutes: 1 }) },
      quiet,
    );
    const who = { open: "ada", perUser: "ada" };
    await limits.hold(who);
    follow(limits.hold(who));
    await pass(0);
    void (await limits.take({ perUser: "ada" })).ok;
    const refused = follow<Answer>(limits.hold(who));
    await pass(0);
    expect(refused.answer).toMatchObject({ ok: false, limit: "perUser" });
  });

  it("aren't held up by one that only watches, which tells whom it would have refused", async () => {
    const told: (string | undefined)[] = [];
    const isWatched = ({ name }: { name: string }) => name === "watched";
    const limits = defineLimits(
      {
        open: concurrency(1, upTo(5)),
        watched: rate(1, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
      },
      {
        ...quiet,
        observe: [{ decision: ({ limits }) => told.push(limits.find(isWatched)?.outcome) }],
      },
    );
    const who = { open: "ada", watched: "ada" };
    const asked = Array.from({ length: 5 }, () =>
      follow<Answer>(limits.run(who, () => new Promise((end) => setTimeout(end, 100)))),
    );
    await pass(1000);
    expect(asked.filter(({ answer }) => answer?.ok)).toHaveLength(5);
    expect(told).toEqual(["PASSED", ...Array(4).fill("WOULD_REFUSE")]);
  });
});

describe("a line that everyone shares", () => {
  const openWork = (size: number) => concurrency(size, upTo(5));
  const perMinute = (size: number, burst = size) => rate(size, { minutes: 1 }, { burst });
  type Own = ReturnType<typeof openWork> | ReturnType<typeof perMinute>;
  const appWith = (perUser: Own, model: Own, store?: BreakableStore) =>
    defineLimits({ model, perUser }, { ...quiet, ...(store === undefined ? {} : { store }) });
  type App = ReturnType<typeof appWith>;
  const ask = (app: App, user: string, workMs = 300) =>
    follow<Answer>(app.run({ model: everyone, perUser: user }, () => sleep(workMs)));
  const countOf = (asked: readonly Followed<Answer>[], isWanted: (answer?: Answer) => boolean) =>
    asked.filter(({ answer }) => isWanted(answer)).length;
  const isRefusedAtOwn = (answer?: Answer) =>
    answer?.ok === false && answer.reason === "OVER_LIMIT" && "perUser" === answer.limit;

  /** Tells how many wait at each limit. */
  const watch = () => {
    let read: () => readonly LimitActivity[] = () => [];
    const start = (_: unknown, now: typeof read) => {
      read = now;
    };
    const waiting = () => Object.fromEntries(read().map(({ limit, waiting }) => [limit, waiting]));
    return { observe: [{ start }], waiting };
  };

  it("goes on for others while somebody waits behind a large request of its own at a limit of its own", async () => {
    const memory = concurrency(10, { counts: "memory", ...upTo(20) });
    const app = defineLimits({ memory, model: openWork(1) }, quiet);
    const run = (user: string, model: typeof everyone | typeof skip, cost: number, ms: number) =>
      follow<Answer>(app.run({ memory: user, model }, () => sleep(ms), { cost: { memory: cost } }));
    run("ada", skip, 5, MINUTE);
    await pass(1);
    const own = [run("ada", skip, 10, 10)];
    const others: Followed<Answer>[] = [];
    for (let i = 0; i < 60; i++) {
      others.push(run(`other-${i}`, everyone, 1, 55));
      if (i === 30) own.push(run("ada", everyone, 1, 10));
      await pass(50);
    }
    await pass(SECOND);
    expect(own.map(({ answer }) => answer)).toEqual([undefined, undefined]);
    // Each begins 5 ms later than the one before it.
    expect(others.map(({ afterMs }) => afterMs)).toEqual(others.map((_, i) => 55 + 5 * i));
  });

  it("lets as many ask at once as there is room for, although they stand behind each other", async () => {
    const store = new BreakableStore();
    store.answersAfterMs = 10;
    const app = appWith(perMinute(100), openWork(4), store);
    for (let i = 0; i < 4; i++) ask(app, `other-${i}`, 100);
    await pass(20);
    const hold = (user: string) => follow<Answer>(app.hold({ model: everyone, perUser: user }));
    const asked: Followed<Answer>[] = [];
    for (const user of ["ada", "cy", "dan", "eve"]) {
      asked.push(hold(user));
      await pass(1);
    }
    await pass(SECOND);
    // The first one finds out how many places are free. The others came 1, 2 and 3 ms after it, and ask together.
    const [first = 0, ...others] = asked.map(({ afterMs }) => afterMs);
    expect(others).toEqual([first + 9, first + 8, first + 7]);
  });

  it("forgets somebody who left while it was looked at", async () => {
    const store = new BreakableStore();
    const { observe, waiting } = watch();
    const limits = { model: openWork(1), perUser: perMinute(100) };
    const app = defineLimits(limits, { ...quiet, store, observe });
    for (const user of ["bob", "cy"]) void app.hold({ model: everyone, perUser: user });
    await pass(1);
    store.answersAfterMs = 10;
    const leaves = new AbortController();
    void app.hold({ model: everyone, perUser: "ada" }, { signal: leaves.signal });
    await pass(5);
    leaves.abort();
    await pass(10);
    expect(waiting()).toMatchObject({ model: 1 });
  });

  it.each([
    { what: "that only watches", size: 1, overLimit: OverLimit.LOG_ONLY },
    { what: "that has room", size: 5, overLimit: OverLimit.REFUSE },
  ])("isn't passed for the block of a limit $what", async ({ size, overLimit }) => {
    const block = { for: { minutes: 10 } };
    const store = new BreakableStore();
    const app = defineLimits(
      {
        model: openWork(1),
        perUser: rate(size, { minutes: 1 }, { block, overLimit }),
        perDay: rate(100, { days: 1 }),
      },
      { ...quiet, store },
    );
    const run = (user: string) =>
      follow<Answer>(app.run({ model: everyone, perUser: user, perDay: user }, () => sleep(100)));
    for (const user of ["ada", "cy"]) {
      run(user);
      await pass(1);
    }
    const before = store.calls.length;
    const again = run("ada");
    await pass(1);
    expect(again.answer).toBeUndefined();
    expect(store.calls.slice(before)).toEqual(["inspect"]);
  });

  it("takes in whoever comes from the line of their own limit, also when it is full", async () => {
    const { observe, waiting } = watch();
    const app = defineLimits({ perUser: openWork(1), model: openWork(1) }, { ...quiet, observe });
    void app.hold({ perUser: skip, model: everyone });
    void app.run({ perUser: "ada", model: skip }, () => sleep(100));
    await pass(1);
    const leaves = new AbortController();
    void app.hold({ perUser: "ada", model: skip }, { signal: leaves.signal });
    await pass(1);
    void app.hold({ perUser: "ada", model: everyone });
    for (let i = 0; i < 10; i++) void app.hold({ perUser: `other-${i}`, model: everyone });
    await pass(1);
    expect(waiting()).toEqual({ perUser: 2, model: 10 });
    leaves.abort();
    await pass(100);
    expect(waiting()).toEqual({ perUser: 0, model: 11 });
  });

  it.each([
    { what: "the caller's own limit", who: (user: string) => ({ perUser: user, model: everyone }) },
    { what: "the shared limit", who: (user: string) => ({ model: everyone, perUser: user }) },
  ])("is passed by nobody who came later, when $what is named first", async ({ who }) => {
    for (const store of [undefined, new BreakableStore()]) {
      const one = concurrency(1, upTo(5));
      const app = appWith(one, one, store);
      let goesOn = true;
      const comesAgain = async () => {
        while (goesOn) await app.run(who("greedy"), () => sleep(20));
      };
      const greedy = Array.from({ length: 6 }, comesAgain);
      await pass(50);
      if (store !== undefined) store.network = Network.NO_CONNECTION;
      const ada = follow<Answer>(app.run(who("ada"), () => sleep(20)));
      await pass(300);
      expect(ada.answer?.ok).toBe(true);
      goesOn = false;
      await pass(SECOND);
      await Promise.all(greedy);
    }
  });

  it("tells whoever comes too late from the line of their own limit when to come again", async () => {
    const tokens = rate(100, { seconds: 1 }, { counts: "tokens", burst: 60, ...upTo(2) });
    const app = defineLimits({ perUser: concurrency(1, upTo(2)), tokens }, quiet);
    const run = (
      perUser: string,
      shared: typeof everyone | typeof skip,
      cost: number,
      ms: number,
    ) =>
      follow<Answer>(
        app.run({ perUser, tokens: shared }, () => sleep(ms), { cost: { tokens: cost } }),
      );
    for (let i = 0; i < 40; i++) run(`other-${i}`, everyone, 10, 0);
    await pass(1);
    for (const ms of [500, 0]) run("ada", skip, 1, ms);
    await pass(1);
    const late = run("ada", everyone, 30, 0);
    await pass(SECOND);
    // Those who came before need 1.9 seconds more, and its own tokens 0.3, which is longer than it may wait.
    expect(late.afterMs).toBeCloseTo(500, -1);
    expect(late.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT", limit: "tokens" });
    expect(late.answer?.retryAfterMs).toBeCloseTo(1700, -1);
  });

  it("tells a large one that comes behind others when its own turn comes, not when it would without them", async () => {
    const shared = rate(10, { seconds: 10 }, { burst: 8, ...tokensUpTo(5) });
    const limits = defineLimits(
      { shared, perUser: rate(100, { minutes: 1 }) },
      { ...quiet, store: new BreakableStore() },
    );
    const take = (
      who: { shared: typeof everyone; perUser: string | typeof skip },
      tokens: number,
    ) => follow<Answer>(limits.take(who, { cost: { tokens } }));
    take({ shared: everyone, perUser: skip }, 8);
    await pass(0);
    take({ shared: everyone, perUser: skip }, 4);
    await pass(0);
    const large = take({ shared: everyone, perUser: "ada" }, 8);
    await pass(0);
    expect(large.answer).toMatchObject({ ok: false, limit: "shared", retryAfterMs: 12_001 });
  });

  it("lets in whoever has room when the turn comes at their own limit, also when others stand in front", async () => {
    const tokens = rate(1000, { minutes: 1 }, { counts: "tokens", burst: 1000, ...upTo(20) });
    const app = defineLimits({ chats: concurrency(1, upTo(20)), tokens }, quiet);
    const ask = (chats: string, signal?: AbortSignal) => {
      const cost = { tokens: 200 };
      const options = signal === undefined ? { cost } : { cost, signal };
      return follow<Answer>(app.hold({ chats, tokens: everyone }, options));
    };
    const first = await holdNow(
      app.hold({ chats: "ada", tokens: everyone }, { cost: { tokens: 1000 } }),
    );
    const leaves = new AbortController();
    ask("ada", leaves.signal);
    await pass(1);
    const bob = ask("bob");
    await pass(1);
    const ada = ask("ada");
    await pass(10 * SECOND);
    leaves.abort();
    await pass(1);
    // Its own place and all the tokens that everybody needs come free in one moment.
    first.setCost({ tokens: 100 });
    void first.end();
    await pass(1);
    expect([bob, ada].map(({ answer }) => answer?.ok)).toEqual([true, true]);
  });

  it.each([
    {
      what: "a rate at a pace",
      tokens: rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(20) }),
    },
    { what: "a rate that counts exactly", tokens: rate(1000, { minutes: 1 }, tokensUpTo(70)) },
    { what: "open work", tokens: concurrency(1000, tokensUpTo(20)) },
  ])(
    "hears from whoever looks what another process has given back at $what",
    async ({ tokens }) => {
      const store = new BreakableStore();
      const limits = { perUser: concurrency(1, upTo(70)), tokens };
      const [here, there] = [1, 2].map(() =>
        defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
      );
      if (here === undefined || there === undefined) throw new Error("There are two processes");
      const large = await holdNow(
        there.hold({ perUser: skip, tokens: everyone }, { cost: { tokens: 1000 } }),
      );
      const cost = { tokens: 200 };
      const own = await holdNow(here.hold({ perUser: "ada", tokens: skip }, { cost }));
      const leaves = new AbortController();
      follow(here.hold({ perUser: "ada", tokens: skip }, { cost, signal: leaves.signal }));
      const ask = (perUser: string, tokens = 200) =>
        follow<Answer>(here.hold({ perUser, tokens: everyone }, { cost: { tokens } }));
      await pass(1);
      const bob = ask("bob");
      await pass(1);
      const ada = ask("ada");
      await pass(2050);
      leaves.abort();
      await pass(1);
      large.setCost({ tokens: 100 });
      await large.end();
      void own.end();
      await pass(1);
      expect([bob, ada].map(({ answer }) => answer?.ok)).toEqual([true, true]);
    },
  );

  describe("while a large request in it could not begin anyhow, since a limit of its own is full", () => {
    const units = (size: number) => concurrency(size, { counts: "units", ...upTo(20) });
    const limits = { gpu: units(10), jobs: concurrency(1, upTo(20)) };

    it.each([
      { first: "the shared limit", who: { gpu: everyone, jobs: "ada" }, jobs: limits.jobs },
      { first: "its own", who: { jobs: "ada", gpu: everyone }, jobs: limits.jobs },
      // Something is left at both then.
      { first: "the shared limit", who: { gpu: everyone, jobs: "ada" }, jobs: units(8) },
    ])("keeps no room for it, when the call names $first first", async ({ who, jobs }) => {
      const app = defineLimits({ gpu: limits.gpu, jobs }, quiet);
      const run = (as: typeof who, units: number, ms: number) =>
        follow<Answer>(app.run(as, () => sleep(ms), { cost: { units } }));
      run(who, 5, 3 * SECOND);
      const large = run(who, 8, 10);
      await pass(100);
      const small = run({ ...who, jobs: "bob" }, 2, 10);
      await pass(100);
      expect(small.afterMs).toBe(10);
      await pass(3 * SECOND);
      expect(large.afterMs).toBe(3010);
    });

    it.each([
      { what: "it came behind somebody", ahead: 2, elsewhere: [5], larges: 1 },
      { what: "several came behind somebody", ahead: 2, elsewhere: [5], larges: 8 },
      {
        what: "it came behind somebody who takes all at first",
        ahead: 3,
        elsewhere: [3, 4],
        larges: 1,
      },
      { what: "nothing was left at either limit as it came", ahead: 0, elsewhere: [5], larges: 1 },
    ])("keeps no room for it either when $what", async ({ ahead, elsewhere, larges }) => {
      const store = new BreakableStore();
      const [here, there] = [1, 2].map(() =>
        defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
      );
      if (here === undefined || there === undefined) throw new Error("There are two processes");
      const run = (app: typeof here, jobs: string, units: number, ms: number) =>
        follow<Answer>(app.run({ gpu: everyone, jobs }, () => sleep(ms), { cost: { units } }));
      const taken = elsewhere.reduce((sum, units) => sum + units);
      run(here, "ada", 10 - taken, 3 * SECOND);
      for (const [at, units] of elsewhere.entries()) run(there, `eve-${at}`, units, 200 + 100 * at);
      await pass(1);
      if (ahead > 0) run(here, "fay", ahead, 3 * SECOND);
      await pass(1);
      const large = Array.from({ length: larges }, () => run(here, "ada", 8, 10));
      await pass(1);
      const small = run(here, "bob", 2, 10);
      await pass(600);
      expect(small.answer?.ok).toBe(true);
      expect(large.map(({ answer }) => answer)).toEqual(large.map(() => undefined));
    });

    it("keeps its place at a rate", async () => {
      const tokens = rate(100, { seconds: 10 }, { counts: "tokens", ...upTo(20) });
      const app = defineLimits({ tokens, jobs: limits.jobs }, quiet);
      const run = (jobs: string | typeof skip, units: number, ms: number) =>
        follow<Answer>(
          app.run({ tokens: units > 0 ? everyone : skip, jobs }, () => sleep(ms), {
            cost: { tokens: units },
          }),
        );
      run(skip, 70, 0);
      run("ada", 0, 5 * SECOND);
      await pass(1);
      const large = run("ada", 80, 0);
      await pass(4 * SECOND);
      const small = run("bob", 30, 0);
      await pass(20 * SECOND);
      expect([large, small].map(({ afterMs }) => afterMs)).toEqual([10_000, 16_000]);
    });
  });

  it("is waited for in the line of all by those who need one place, so that the store hears of one limit", async () => {
    const store = new BreakableStore();
    let looks = 0;
    const inspect = store.inspect.bind(store);
    store.inspect = (asked) => {
      looks += asked.length;
      return inspect(asked);
    };
    const limits = { model: openWork(1), jobs: concurrency(1, upTo(20)) };
    const app = defineLimits(limits, { ...quiet, store });
    const hold = (model: typeof everyone | typeof skip, jobs: string | typeof skip) =>
      follow<Answer>(app.hold({ model, jobs }));
    const users = Array.from({ length: 20 }, (_, i) => `user-${i}`);
    hold(everyone, skip);
    for (const user of users) hold(skip, user);
    await pass(1);
    for (const user of users) hold(everyone, user);
    await pass(2 * SECOND);
    // Somebody looks at most every 50 ms.
    expect(looks).toBeLessThan(40);
  });

  it.each([
    { what: "that all share", who: everyone },
    { what: "of its own", who: "ada" },
  ])(
    "is saved up for a large request, also while a limit $what is full now and then",
    async ({ who }) => {
      const wait = { overLimit: { waitUpTo: { seconds: 20 }, maxWaiting: { total: 1000 } } };
      const limits = {
        gpu: concurrency(10, { counts: "units", ...wait }),
        disk: concurrency(1, wait),
      };
      const app = defineLimits(limits, quiet);
      const run = (units: number, disk: typeof everyone | typeof skip | string, ms: number) =>
        follow<Answer>(
          app.run({ gpu: units > 0 ? everyone : skip, disk }, () => sleep(ms), { cost: { units } }),
        );
      let large: Followed<Answer> | undefined;
      for (let ms = 0; ms < 10 * SECOND; ms += 100) {
        run(1, skip, SECOND);
        if (ms % 700 === 0) run(0, who, 510);
        if (ms === 2 * SECOND) large = run(8, who, 10);
        await pass(100);
      }
      expect(large?.afterMs).toBeLessThan(SECOND);
    },
  );

  it("goes on when a place comes free elsewhere, also when whoever sees it needs more", async () => {
    const store = new BreakableStore();
    const limits = {
      perUser: concurrency(1, upTo(20)),
      memory: concurrency(10, { counts: "memory", ...upTo(20) }),
    };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const hold = (app: typeof here, perUser: string | typeof skip, memory: number) =>
      app.hold({ perUser, memory: everyone }, { cost: { memory } });
    const small = await holdNow(hold(there, skip, 5));
    await holdNow(hold(there, skip, 5));
    const own = await holdNow(here.hold({ perUser: "ada", memory: skip }, { cost: { memory: 0 } }));
    const leaves = new AbortController();
    const elsewhere = { cost: { memory: 0 }, signal: leaves.signal };
    void here.hold({ perUser: "ada", memory: skip }, elsewhere);
    const bob = follow<Answer>(hold(here, "bob", 4));
    await pass(1);
    void hold(here, "ada", 9);
    // The line has just been looked at, and the next look comes after a quarter of a second.
    await pass(610);
    leaves.abort();
    await small.end();
    void own.end();
    await pass(1);
    expect(bob.answer?.ok).toBe(true);
  });

  it("asks when its time has come, when somebody has seen that it comes sooner", async () => {
    const store = new BreakableStore();
    const limits = {
      tokens: rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(20) }),
      perDay: rate(100, { days: 1 }),
    };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const large = await holdNow(
      there.hold({ tokens: everyone, perDay: skip }, { cost: { tokens: 1000 } }),
    );
    const bob = follow<Answer>(
      here.take({ tokens: everyone, perDay: skip }, { cost: { tokens: 200 } }),
    );
    await pass(1100);
    // 18 have come back by themselves, so 190 are free then, and the other 10 take 0.6 seconds.
    large.setCost({ tokens: 828 });
    await large.end();
    void here.take({ tokens: everyone, perDay: "ada" }, { cost: { tokens: 10 } });
    await pass(550);
    expect(bob.answer).toBeUndefined();
    await pass(100);
    expect(bob.answer?.ok).toBe(true);
  });

  it("doesn't ask sooner because somebody behind the first one needs less", async () => {
    const store = new BreakableStore();
    const tokens = rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(60) });
    const app = defineLimits({ perUser: concurrency(1, upTo(60)), tokens }, { ...quiet, store });
    const run = (
      perUser: string | typeof skip,
      shared: typeof everyone | typeof skip,
      cost: number,
      ms: number,
    ) => app.run({ perUser, tokens: shared }, () => sleep(ms), { cost: { tokens: cost } });
    void run(skip, everyone, 1000, 0);
    for (const ms of [100, 0]) void run("ada", skip, 0, ms);
    await pass(1);
    void run("bob", everyone, 500, 0);
    void run("ada", everyone, 10, 0);
    await pass(1);
    const before = store.calls.length;
    // Its own 10 are free after 0.6 seconds, and those of the first one after half a minute.
    await pass(950);
    // The two of ada, one after the other.
    expect(store.calls.slice(before).filter((call) => call === "check")).toHaveLength(2);
  });

  it("keeps somebody small who has waited elsewhere behind a large request that came first", async () => {
    const memory = concurrency(10, { counts: "memory", ...upTo(5) });
    const app = defineLimits({ perUser: concurrency(1, upTo(5)), memory }, quiet);
    const run = (
      perUser: string | typeof skip,
      shared: typeof everyone | typeof skip,
      cost: number,
      ms: number,
    ) =>
      follow<Answer>(
        app.run({ perUser, memory: shared }, () => sleep(ms), { cost: { memory: cost } }),
      );
    run(skip, everyone, 5, 2 * SECOND);
    for (const ms of [100, 0]) run("ada", skip, 0, ms);
    await pass(1);
    run("bob", everyone, 10, 300);
    await pass(1);
    const small = run("ada", everyone, 1, 0);
    await pass(2 * SECOND);
    expect(small.answer).toBeUndefined();
    await pass(300);
    expect(small.answer?.ok).toBe(true);
  });

  it.each([skip, "ada"])(
    "lets nobody new pass a large request until that one gives up, whether a day is counted or not: %s",
    async (perDay) => {
      const memory = concurrency(10, { counts: "memory", ...upTo(5) });
      const app = defineLimits({ memory, perDay: rate(100, { days: 1 }) }, quiet);
      const run = (cost: number, ms: number) =>
        follow<Answer>(
          app.run({ memory: everyone, perDay }, () => sleep(ms), { cost: { memory: cost } }),
        );
      run(5, MINUTE);
      await pass(1);
      run(10, 0);
      await pass(100);
      const small = run(1, 0);
      await pass(4850);
      expect(small.answer).toBeUndefined();
      await pass(100);
      expect(small.answer?.ok).toBe(true);
    },
  );

  it.each([
    { how: "one after the other", apartMs: 1 },
    { how: "all at once", apartMs: 0 },
  ])(
    "refuses at once whoever comes too late, also when small ones wait behind large ones that came $how",
    async ({ apartMs }) => {
      const tokens = rate(100, { seconds: 1 }, { burst: 90, ...tokensUpTo(2) });
      const app = defineLimits({ tokens, perUser: perMinute(1000) }, quiet);
      const take = (perUser: string, cost: number) =>
        follow<Answer>(app.take({ tokens: everyone, perUser }, { cost: { tokens: cost } }));
      take("first", 90);
      await pass(apartMs);
      for (const [at, cost] of [70, 70, 10, 10, 10].entries()) {
        take(`other-${at}`, cost);
        await pass(apartMs);
      }
      await pass(1);
      const late = take("ada", 70);
      await pass(1);
      expect(late.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT", limit: "tokens" });
      expect(late.answer?.retryAfterMs).toBeCloseTo(2400, -2);
    },
  );

  it.each([
    { what: "no day counted", perDay: skip, options: quiet },
    { what: "a day counted", perDay: "ada", options: quiet },
    {
      what: "a day counted in a shared store",
      perDay: "ada",
      options: { ...quiet, store: new BreakableStore() },
    },
  ])(
    "lets a new one wait as long as its own limit allows when that one is full too, with $what",
    async ({ perDay, options }) => {
      const app = defineLimits(
        { model: openWork(1), perUser: concurrency(1, upTo(0.5)), perDay: rate(1000, { days: 1 }) },
        options,
      );
      const run = (perUser: string, model: typeof everyone | typeof skip, ms: number) =>
        follow<Answer>(app.run({ model, perUser, perDay }, () => sleep(ms)));
      run("bob", everyone, 1500);
      run("ada", skip, SECOND);
      await pass(1);
      run("cy", everyone, 100);
      await pass(1);
      const waits = run("ada", everyone, 10);
      await pass(2 * SECOND);
      expect(waits).toMatchObject({ answer: { ok: false, limit: "perUser" }, afterMs: 500 });
    },
  );

  it("tells whoever comes too late so at once, also when something was given back just now", async () => {
    const store = new BreakableStore();
    const tokens = rate(100, { seconds: 1 }, { burst: 100, ...tokensUpTo(2) });
    const app = defineLimits({ tokens }, { ...quiet, store });
    const hold = (cost: number) => app.hold({ tokens: everyone }, { cost: { tokens: cost } });
    const first = await holdNow(hold(100));
    store.answersAfterMs = 5;
    for (let i = 0; i < 19; i++) void hold(10);
    await pass(20);
    first.setCost({ tokens: 99 });
    void first.end();
    await pass(6);
    // The one in front is asking, so nobody knows how much is free. 19 with 10 wait, which takes almost 1.9 seconds.
    const late = follow<Answer>(hold(25));
    await pass(10);
    expect(late.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
  });

  it.each([
    {
      what: "counts exactly",
      tokens: rate(1000, { minutes: 1 }, tokensUpTo(40)),
      cost: 50,
      ahead: 200,
    },
    {
      what: "lets through at a pace",
      tokens: rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(25) }),
      cost: 250,
      ahead: 350,
    },
  ])(
    "works out anew whose turn comes when, after another process has given something back, at a rate that $what",
    async ({ tokens, cost, ahead }) => {
      const store = new BreakableStore();
      const limits = { perUser: concurrency(1, upTo(40)), tokens };
      const [here, there] = [1, 2].map(() =>
        defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
      );
      if (here === undefined || there === undefined) throw new Error("There are two processes");
      const large = (units: number) =>
        holdNow(there.hold({ perUser: skip, tokens: everyone }, { cost: { tokens: units } }));
      await large(300);
      await pass(30 * SECOND);
      const second = await large(700);
      const nothing = { cost: { tokens: 0 } };
      const own = await holdNow(here.hold({ perUser: "ada", tokens: skip }, nothing));
      const ask = (perUser: string, units: number) =>
        follow<Answer>(here.hold({ perUser, tokens: everyone }, { cost: { tokens: units } }));
      await pass(1);
      const bob = ask("bob", ahead);
      await pass(1);
      void here.run({ perUser: "ada", tokens: skip }, () => undefined, nothing);
      await pass(1);
      const ada = ask("ada", 500);
      await pass(100);
      second.setCost({ tokens: cost });
      await second.end();
      void own.end();
      await pass(1);
      // There is room for bob now, and for both of them half a minute later at the latest.
      expect([bob, ada].map(({ answer }) => answer?.ok)).toEqual([true, undefined]);
      await pass(31 * SECOND);
      expect(ada.answer?.ok).toBe(true);
    },
  );

  it.each([
    { what: "that counts exactly", more: {}, afterSeconds: 45 },
    { what: "at a pace", more: { burst: 1000 }, afterSeconds: 1 },
  ])(
    "refuses nobody by a guess when something was given back just now, at a rate $what",
    async ({ more, afterSeconds }) => {
      const store = new BreakableStore();
      const tokens = rate(1000, { minutes: 1 }, { ...more, ...tokensUpTo(20) });
      const app = defineLimits({ tokens }, { ...quiet, store });
      const hold = (cost: number) => app.hold({ tokens: everyone }, { cost: { tokens: cost } });
      const large = await holdNow(hold(1000));
      await pass(afterSeconds * SECOND);
      void hold(200);
      await pass(1);
      large.setCost({ tokens: 0 });
      void large.end();
      store.answersAfterMs = 5;
      await pass(2);
      // The one in front is asking, and nobody knows yet that everything is free.
      const comes = follow<Answer>(hold(500));
      await pass(20);
      expect(comes.answer?.ok).toBe(true);
    },
  );

  it("refuses nobody by an answer from before something was given back", async () => {
    const store = new BreakableStore();
    const tokens = rate(1000, { minutes: 1 }, tokensUpTo(20));
    const app = defineLimits({ tokens }, { ...quiet, store });
    const hold = (cost: number) => app.hold({ tokens: everyone }, { cost: { tokens: cost } });
    await holdNow(hold(500));
    await pass(30 * SECOND);
    const small = await holdNow(hold(100));
    const large = await holdNow(hold(400));
    await pass(15 * SECOND);
    void hold(250);
    await pass(1);
    // The one in front asks when the small one ends, and hears 10 ms later what held before the large one ended too.
    small.setCost({ tokens: 0 });
    void small.end();
    store.answersAfterMs = 10;
    await pass(1);
    store.answersAfterMs = 1;
    large.setCost({ tokens: 0 });
    void large.end();
    await pass(2);
    const comes = follow<Answer>(hold(600));
    await pass(16 * SECOND);
    expect(comes.answer?.ok).toBe(true);
  });

  it("refuses nobody by the answer of another one while its own is on the way", async () => {
    const store = new BreakableStore();
    const limits = { tokens: rate(1000, { minutes: 1 }, tokensUpTo(20)) };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const hold = (app: typeof here, cost: number) =>
      app.hold({ tokens: everyone }, { cost: { tokens: cost } });
    await holdNow(hold(there, 300));
    const large = await holdNow(hold(here, 700));
    await pass(45 * SECOND);
    void hold(here, 200);
    await pass(1);
    // The first one's answer, and then those of the two behind it. Every other call is answered at once.
    const delays = [0, 5, 0, 20, 5];
    Object.defineProperty(store, "answersAfterMs", { get: () => delays.shift() ?? 0 });
    large.setCost({ tokens: 0 });
    void large.end();
    await pass(1);
    const [large400, small100] = [400, 100].map((cost) => follow<Answer>(hold(here, cost)));
    await pass(1);
    void hold(there, 50);
    await pass(10);
    expect(small100?.answer).toBeUndefined();
    await pass(20);
    expect(large400?.answer?.ok).toBe(true);
  });

  it("refuses nobody any more once the override lets go, however many have just come", async () => {
    const store = new BreakableStore();
    let override: Override | undefined;
    const tokens = rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(20) });
    const app = defineLimits({ tokens }, { ...quiet, store, override: () => override });
    const hold = (cost: number) => app.hold({ tokens: everyone }, { cost: { tokens: cost } });
    const large = await holdNow(hold(1000));
    await pass(SECOND);
    void hold(200);
    await pass(1);
    large.setCost({ tokens: 0 });
    void large.end();
    store.answersAfterMs = 5;
    await pass(2);
    const waiting = Array.from({ length: 150 }, () => follow<Answer>(hold(500)));
    override = Override.LOG_ONLY;
    void hold(1);
    await pass(100);
    expect(waiting.filter(({ answer }) => answer?.ok)).toHaveLength(150);
  });

  it.each([Override.LOG_ONLY, Override.OFF])(
    "refuses nobody by the answer to another one once the override says %s",
    async (said) => {
      const store = new BreakableStore();
      let override: Override | undefined;
      const wrongCodes = failures(1, { minutes: 10 }, upTo(5));
      const app = defineLimits(
        { wrongCodes, calls: perMinute(9) },
        { ...quiet, store, override: () => override },
      );
      const failed = await holdNow(app.hold({ wrongCodes: "ada", calls: skip }));
      store.answersAfterMs = 5;
      const hold = () => follow<Answer>(app.hold({ wrongCodes: "ada", calls: skip }));
      const waiting = [hold(), hold(), hold()];
      await pass(20);
      void failed.end({ failed: true });
      // The first of them has just asked, and is told that real failures fill the limit.
      await pass(7);
      override = said;
      void app.hold({ wrongCodes: skip, calls: "bob" });
      await pass(20);
      expect(waiting.slice(1).map(({ answer }) => answer?.ok)).toEqual([true, true]);
    },
  );

  it.each([
    ["while the line knew its time", 1],
    ["while nobody knew it", 0],
  ])("lets somebody wait to the end who came %s, although the time moves back", async (_, cost) => {
    const store = new BreakableStore();
    const limits = { tokens: rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(20) }) };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const hold = (app: typeof here, tokens: number) =>
      app.hold({ tokens: everyone }, { cost: { tokens } });
    await holdNow(hold(here, 899));
    const large = await holdNow(hold(here, 100));
    const small = await holdNow(hold(here, 1));
    await pass(1);
    void hold(here, 200);
    await pass(1);
    store.answersAfterMs = 2;
    small.setCost({ tokens: cost });
    void small.end();
    await pass(3);
    // 200 and 100 are there after 18 seconds.
    const comes = follow<Answer>(hold(here, 100));
    await pass(10_100);
    // Another process takes most of what has come back, so now it takes 22 seconds.
    void hold(there, 160);
    await pass(100);
    large.setCost({ tokens: 0 });
    void large.end();
    await pass(3);
    void hold(here, 1);
    await pass(5 * SECOND);
    expect(comes.answer).toBeUndefined();
    await pass(5 * SECOND);
    expect(comes).toMatchObject({ answer: { reason: "OVER_LIMIT" }, afterMs: 20 * SECOND });
  });

  it("keeps what comes free for a large one in front, also when that isn't enough for it yet", async () => {
    const store = new BreakableStore();
    const memory = concurrency(10, { counts: "memory", ...upTo(9, 10) });
    const app = defineLimits({ memory }, { ...quiet, store });
    const hold = (cost: number) => app.hold({ memory: everyone }, { cost: { memory: cost } });
    const [five, four] = [await holdNow(hold(5)), await holdNow(hold(4))];
    const large = follow<Answer>(hold(9));
    await pass(1);
    const small = follow<Answer>(hold(1));
    await pass(1);
    follow(hold(9));
    store.answersAfterMs = 1;
    void five.end();
    await pass(10);
    const before = store.checks.length;
    await pass(SECOND);
    expect([large, small].map(({ answer }) => answer)).toEqual([undefined, undefined]);
    // Looks are enough to see that there is no more.
    expect(store.checks.length).toBe(before);
    void four.end();
    await pass(10);
    expect([large, small].map(({ answer }) => answer?.ok)).toEqual([true, true]);
    // The one behind them has no other limit to ask about.
    expect(store.checks.length).toBe(before + 2);
  });

  it.each([
    { what: "is still not enough for it", freed: 1, areIn: [undefined, undefined] },
    { what: "is enough for it", freed: 5, areIn: [true, true] },
  ])(
    "goes on in order when somebody sees, just as the front is told to wait, that what is free now $what",
    async ({ freed, areIn }) => {
      // Between a question and the end of its answer lie some steps of the program, and the other one comes at each of them.
      for (let steps = 0; steps < 30; steps++) {
        const store = new BreakableStore();
        const limits = {
          gpu: concurrency(10, { counts: "units", ...upTo(5) }),
          perDay: rate(100, { days: 1 }),
        };
        const [here, there] = [
          defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
          defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
        ];
        const hold = (app: typeof here, units: number, perDay: string | typeof skip = skip) =>
          app.hold({ gpu: everyone, perDay }, { cost: { units } });
        const own = await holdNow(hold(here, 2));
        const others = await holdNow(hold(there, freed));
        await holdNow(hold(there, 8 - freed));
        const large = follow<Answer>(hold(here, 6));
        await pass(1);
        void own.end();
        void others.end();
        for (let step = 0; step < steps; step++) await Promise.resolve();
        const small = follow<Answer>(hold(here, 1, "ada"));
        await pass(1);
        expect([steps, large.answer?.ok, small.answer?.ok]).toEqual([steps, ...areIn]);
        await Promise.all([here, there].map((app) => app.close({ within: { seconds: 0 } })));
      }
    },
  );

  it("knows from its own looks what another process has taken", async () => {
    const store = new BreakableStore();
    const limits = { tokens: rate(1000, { minutes: 1 }, { burst: 1000, ...tokensUpTo(60) }) };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const hold = (app: typeof here, cost: number) =>
      app.hold({ tokens: everyone }, { cost: { tokens: cost } });
    await holdNow(hold(here, 1000));
    await pass(1);
    void hold(here, 900);
    await pass(10 * SECOND);
    await holdNow(hold(there, 100));
    await pass(2 * SECOND);
    // Its turn would come after 59 seconds, and what the other process took makes that 65.
    const comes = follow<Answer>(hold(here, 280));
    await pass(1);
    expect(comes.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    expect(comes.answer?.retryAfterMs).toBeCloseTo(64_800, -3);
  });

  it("doesn't believe a look that began before something was given back", async () => {
    const store = new BreakableStore();
    const tokens = rate(1000, { minutes: 1 }, tokensUpTo(10));
    const app = defineLimits({ tokens, perDay: rate(100, { days: 1 }) }, { ...quiet, store });
    const hold = (cost: number, perDay: string | typeof skip = skip) =>
      app.hold({ tokens: everyone, perDay }, { cost: { tokens: cost } });
    await holdNow(hold(500));
    await pass(30 * SECOND);
    const second = await holdNow(hold(500));
    await pass(25 * SECOND);
    void hold(100);
    await pass(1);
    store.answersAfterMs = 10;
    void hold(100, "ada");
    await pass(1);
    store.answersAfterMs = 1;
    second.setCost({ tokens: 0 });
    void second.end();
    store.answersAfterMs = 30;
    await pass(12);
    // 500 are free by now, and 500 more in 5 seconds. Before that it would have been 35 seconds for this one.
    const late = follow<Answer>(hold(600));
    await pass(6 * SECOND);
    expect(late.answer?.ok).toBe(true);
  });

  it("sends nobody back and forth between two limits while those in front are asking", async () => {
    const store = new BreakableStore();
    const four = concurrency(4, upTo(5, 20));
    const app = defineLimits(
      { model: four, provider: four, perDay: rate(100, { days: 1 }) },
      { ...quiet, store },
    );
    const both = { model: everyone, provider: everyone, perDay: skip };
    const busy = await Promise.all([1, 2, 3, 4].map(() => holdNow(app.hold(both))));
    const work = () => sleep(1);
    const waiting: Followed<Answer>[] = [];
    for (const ask of [
      () => app.run({ ...both, provider: skip }, work),
      () => app.run({ ...both, model: skip }, work),
      () => app.run(both, work),
      () => app.run({ provider: everyone, model: everyone, perDay: skip }, work),
      () => app.run({ ...both, provider: skip }, work),
      () => app.run({ ...both, model: skip }, work),
      () => app.run({ ...both, provider: skip }, work),
      () => app.run({ ...both, model: skip }, work),
    ]) {
      waiting.push(follow<Answer>(ask()));
      await pass(1);
    }
    store.answersAfterMs = 1;
    store.arrivesAfterMs = { check: 50 };
    for (const held of busy) void held.end();
    await pass(5);
    const before = store.calls.length;
    // It looks, and tells the line that there is room.
    waiting.push(follow<Answer>(app.run({ ...both, provider: skip, perDay: "ada" }, work)));
    await pass(40);
    expect(store.calls.length - before).toBeLessThan(13);
    await pass(20);
    // There was room for the first four at once, and nobody who came later has kept them from it.
    expect(waiting.slice(0, 4).every(({ answer }) => answer?.ok)).toBe(true);
    await pass(SECOND);
    expect(waiting.every(({ answer }) => answer?.ok)).toBe(true);
  });

  it("lets two of the same moment in, each of which waits where the other has to go next", async () => {
    const store = new BreakableStore();
    const app = defineLimits({ model: openWork(1), disk: openWork(1) }, { ...quiet, store });
    const busy = await holdNow(app.hold({ model: everyone, disk: everyone }));
    const both = [
      follow<Answer>(app.run({ model: everyone, disk: everyone }, () => sleep(10))),
      follow<Answer>(app.run({ disk: everyone, model: everyone }, () => sleep(10))),
    ];
    await pass(1);
    store.answersAfterMs = 1;
    const before = store.calls.length;
    void busy.end();
    await pass(100);
    expect(both.map(({ answer }) => answer?.ok)).toEqual([true, true]);
    expect(store.calls.length - before).toBeLessThan(20);
  });

  it("sends nobody back and forth either while a large request stands in front at both", async () => {
    const store = new BreakableStore();
    const memory = concurrency(10, { counts: "memory", ...upTo(9) });
    const disk = concurrency(10, { counts: "disk", ...upTo(9) });
    const app = defineLimits({ memory, disk }, { ...quiet, store });
    const both = (units: number) => ({ cost: { memory: units, disk: units } });
    const held = [];
    for (const units of [5, 4])
      held.push(await holdNow(app.hold({ memory: everyone, disk: everyone }, both(units))));
    const work = () => sleep(1);
    void app.run({ memory: everyone, disk: skip }, work, both(9));
    void app.run({ memory: skip, disk: everyone }, work, both(9));
    await pass(1100);
    const small: Followed<Answer>[] = [];
    for (const ask of [
      () => app.run({ memory: everyone, disk: skip }, work, both(2)),
      () => app.run({ memory: skip, disk: everyone }, work, both(2)),
      () => app.run({ memory: everyone, disk: everyone }, work, both(2)),
      () => app.run({ disk: everyone, memory: everyone }, work, both(2)),
    ]) {
      small.push(follow<Answer>(ask()));
      await pass(1);
    }
    store.answersAfterMs = 1;
    store.arrivesAfterMs = { check: 50 };
    let before = store.calls.length;
    for (const [one, areIn] of [
      [held[0], false],
      [held[1], true],
    ] as const) {
      void one?.end();
      await pass(250);
      expect(small.map(({ answer }) => answer !== undefined)).toEqual(small.map(() => areIn));
      expect(store.calls.length - before).toBeLessThan(20);
      before = store.calls.length;
    }
  });

  it("refuses at once whoever has failed too often, also while others wait at the shared limit", async () => {
    const app = defineLimits(
      {
        model: openWork(1),
        wrongCodes: failures(1, { minutes: 10 }, upTo(5)),
        perDay: perMinute(9),
      },
      quiet,
    );
    const failed = await holdNow(app.hold({ model: skip, wrongCodes: "ada", perDay: "ada" }));
    await failed.end({ failed: true });
    const run = (user: string) =>
      follow<Answer>(app.hold({ model: everyone, wrongCodes: user, perDay: user }));
    for (const user of ["bob", "cy"]) {
      run(user);
      await pass(1);
    }
    const ada = run("ada");
    await pass(1);
    expect(ada.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT", limit: "wrongCodes" });
  });

  it("asks the store nothing for a new one that has to go behind others, also beside a limit that only watches", async () => {
    const store = new BreakableStore();
    const watched = rate(1, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY });
    const app = defineLimits({ model: openWork(1), watched }, { ...quiet, store });
    const run = () => void app.run({ model: everyone, watched: "ada" }, () => sleep(MINUTE));
    for (let i = 0; i < 2; i++) {
      run();
      await pass(1);
    }
    const before = store.calls.length;
    run();
    await pass(1);
    expect(store.calls.length - before).toBe(0);
  });

  it("tells an observer what a look has found when the line is full", async () => {
    const decisions: Decision[] = [];
    const observe = [{ decision: (one: Decision) => void decisions.push(one) }];
    const wait = { waitUpTo: { seconds: 5 }, maxWaiting: { total: 1 } };
    const limits = {
      model: concurrency(1, { overLimit: wait }),
      perDay: rate(100, { days: 1 }),
    };
    const app = defineLimits(limits, { ...quiet, store: new BreakableStore(), observe });
    for (let i = 0; i < 3; i++) {
      void app.hold({ model: everyone, perDay: "ada" });
      await pass(1);
    }
    expect(decisions.at(-1)).toMatchObject({
      reason: "TOO_MANY_WAITING",
      limits: [
        { name: "model", outcome: "REFUSED", state: { left: 0 } },
        { name: "perDay", outcome: "PASSED", state: { left: 99 } },
      ],
    });
  });

  it("tells an observer nothing about a limit that nobody asked, since the line was full", async () => {
    const decisions: Decision[] = [];
    const observe = [{ decision: (one: Decision) => void decisions.push(one) }];
    const app = defineLimits(
      {
        model: concurrency(1, {
          overLimit: { waitUpTo: { seconds: 5 }, maxWaiting: { total: 1 } },
        }),
        perUser: concurrency(5, upTo(5)),
        perDay: rate(100, { days: 1 }),
      },
      { ...quiet, observe },
    );
    for (let i = 0; i < 3; i++) {
      void app.hold({ model: everyone, perUser: "ada", perDay: "ada" });
      await pass(1);
    }
    expect(decisions.at(-1)?.limits).toEqual([
      {
        name: "model",
        outcome: "REFUSED",
        who: everyone,
        cost: 1,
        state: { size: 1, left: 0 },
      },
      {
        name: "perDay",
        outcome: "PASSED",
        who: "ada",
        cost: 1,
        state: { size: 100, left: 99, fullAgainMs: expect.any(Number) },
      },
    ]);
  });

  it("sees at once that somebody has failed too often, also when no other limit refuses at once", async () => {
    const limits = { model: openWork(1), wrongCodes: failures(1, { minutes: 10 }, upTo(5)) };
    const app = defineLimits(limits, quiet);
    const failed = await holdNow(app.hold({ model: skip, wrongCodes: "ada" }));
    await failed.end({ failed: true });
    for (const user of ["bob", "cy"]) {
      void app.hold({ model: everyone, wrongCodes: user });
      await pass(1);
    }
    const ada = follow<Answer>(app.hold({ model: everyone, wrongCodes: "ada" }));
    await pass(1);
    expect(ada.answer).toMatchObject({ ok: false, reason: "OVER_LIMIT", limit: "wrongCodes" });
  });

  it("tells what is left also of the limit where it would have to wait too long behind others", async () => {
    const waitUpTo = { seconds: 5 };
    const line = rate(1, { seconds: 4 }, { overLimit: { waitUpTo } });
    const app = defineLimits({ exact: rate(9, { minutes: 1 }), line }, quiet);
    void app.take({ line: "ada" });
    void app.take({ line: "ada" });
    await pass(1);
    expect(await app.take({ exact: "ada", line: "ada" })).toMatchObject({
      reason: "OVER_LIMIT",
      limit: "line",
      limits: { exact: { left: 9 }, line: { size: 1, left: 0 } },
    });
  });

  it("tells no numbers of an earlier look when somebody who went behind others is refused", async () => {
    const limits = { model: openWork(1), perUser: perMinute(5), perDay: rate(100, { days: 1 }) };
    const app = defineLimits(limits, quiet);
    const hold = (user: string) => app.hold({ model: everyone, perUser: user, perDay: user });
    const first = await holdNow(hold("bob"));
    for (const user of ["cy", "dan"]) void hold(user);
    await pass(1);
    void first.end();
    // It sees the free place, which is for the first of the two before it.
    const waits = follow(hold("ada"));
    await pass(SECOND);
    void app.close({ within: { seconds: 0 } });
    await pass(1);
    expect(waits.answer).toMatchObject({ ok: false, reason: "CLOSING" });
    expect(waits.answer?.limits).toEqual({});
  });

  it("refuses at once whoever can never pass, also while others wait", async () => {
    const memory = concurrency(10, { counts: "memory", ...upTo(5) });
    const app = defineLimits({ memory }, quiet);
    const hold = (cost: number) =>
      follow<Answer>(app.hold({ memory: everyone }, { cost: { memory: cost } }));
    hold(10);
    hold(10);
    await pass(1);
    const large = hold(11);
    await pass(1);
    expect(large.answer).toMatchObject({ ok: false, reason: "NEVER_FITS" });
  });

  it("lets both of two in that came in the same moment and wait where the other one goes next", async () => {
    const app = defineLimits({ model: openWork(1), provider: openWork(1) }, quiet);
    void app.run({ model: everyone, provider: skip }, () => sleep(100));
    void app.run({ model: skip, provider: everyone }, () => sleep(100));
    await pass(1);
    const both = [
      follow<Answer>(app.run({ model: everyone, provider: everyone }, () => sleep(10))),
      follow<Answer>(app.run({ provider: everyone, model: everyone }, () => sleep(10))),
    ];
    await pass(150);
    expect(both.map(({ answer }) => answer?.ok)).toEqual([true, true]);
  });

  it("isn't passed by those who come from the line of another shared limit", async () => {
    const one = concurrency(1, upTo(5));
    const app = defineLimits({ large: one, provider: one }, quiet);
    let goesOn = true;
    const ofLarge = async () => {
      while (goesOn) await app.run({ large: everyone, provider: everyone }, () => sleep(20));
    };
    const others = Array.from({ length: 6 }, ofLarge);
    await pass(50);
    const small = follow<Answer>(app.run({ provider: everyone }, () => sleep(20)));
    await pass(300);
    expect(small.answer?.ok).toBe(true);
    goesOn = false;
    await pass(SECOND);
    await Promise.all(others);
  });

  it("lets nobody pass the earlier ones of a team who wait for it, while the shared line itself is empty", async () => {
    const store = new BreakableStore();
    store.answersAfterMs = 10;
    const limits = { perTeam: openWork(1), model: openWork(1) };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const order: string[] = [];
    const run = (app: typeof here, name: string, uses: "team" | "model" | "both", ms: number) =>
      follow<Answer>(
        app.run(
          { perTeam: uses === "model" ? skip : "red", model: uses === "team" ? skip : everyone },
          () => {
            order.push(name);
            return sleep(ms);
          },
        ),
      );
    run(here, "team busy", "team", 50);
    run(here, "model busy", "model", 90);
    await pass(1);
    for (const name of ["first", "second", "third"]) {
      run(here, name, "both", 5);
      await pass(1);
    }
    await pass(77);
    // The first one stands in the shared line and will find its team busy, just when the third one asks.
    run(there, "team busy elsewhere", "team", 20);
    await pass(2 * SECOND);
    expect(order.slice(-3)).toEqual(["first", "second", "third"]);
  });

  it("holds up nothing else of a caller whose requests wait there", async () => {
    const waits = concurrency(2, upTo(10));
    const app = defineLimits(
      { slow: concurrency(1, upTo(10)), quick: waits, perUser: waits },
      quiet,
    );
    const run = (shared: { slow?: typeof everyone; quick?: typeof everyone }, user: string) =>
      follow<Answer>(
        app.run({ slow: skip, quick: skip, ...shared, perUser: user }, () => sleep(50)),
      );
    void app.hold({ slow: everyone, quick: skip, perUser: "bob" });
    await pass(1);
    const toSlow = Array.from({ length: 3 }, () => run({ slow: everyone }, "ada"));
    await pass(1);
    const others = [run({ quick: everyone }, "ada"), run({}, "ada")];
    await pass(1);
    expect(inAfter(others)).toEqual([undefined, undefined]);
    await pass(60);
    expect(inAfter(others)).toEqual([50, 50]);
    expect(inAfter(toSlow)).toEqual([undefined, undefined, undefined]);
  });

  it("leaves no place idle when the one in front has to go behind others elsewhere", async () => {
    const app = defineLimits({ perTeam: openWork(1), perUser: openWork(1) }, quiet);
    const run = (
      who: { perTeam: string | typeof skip; perUser: string | typeof skip },
      ms: number,
    ) => follow<Answer>(app.run(who, () => sleep(ms)));
    run({ perTeam: "ours", perUser: skip }, 100);
    run({ perTeam: skip, perUser: "ada" }, MINUTE);
    await pass(1);
    run({ perTeam: skip, perUser: "ada" }, MINUTE);
    run({ perTeam: "ours", perUser: skip }, 10);
    await pass(1);
    // It stands behind its team first, and then has to go behind the other one of its user.
    run({ perTeam: "ours", perUser: "ada" }, MINUTE);
    await pass(1);
    const next = run({ perTeam: "ours", perUser: skip }, 0);
    await pass(110);
    expect(next.answer?.ok).toBe(true);
  });

  it("lets the next one of a caller in at once when one of theirs goes on to another line", async () => {
    const one = openWork(1);
    const app = defineLimits({ model: one, perTeam: one, perUser: one }, quiet);
    const run = (
      who: { model?: typeof everyone; perTeam?: string; perUser?: string },
      ms: number,
    ) =>
      follow<Answer>(
        app.run({ model: skip, perTeam: skip, perUser: skip, ...who }, () => sleep(ms)),
      );
    run({ model: everyone, perUser: "bob" }, 1000);
    await pass(1);
    run({ model: everyone, perTeam: "red", perUser: "ada" }, 10);
    await pass(1);
    const next = run({ model: everyone, perUser: "ada" }, 0);
    await pass(1);
    // The first one finds the shared place free, and its team busy.
    run({ perTeam: "red" }, 3000);
    await pass(1000);
    expect(next.answer?.ok).toBe(true);
  });

  it("lets nobody wait longer since others go before them at a second shared limit", async () => {
    const app = defineLimits({ provider: concurrency(1, upTo(1)), model: openWork(1) }, quiet);
    const hold = (uses: "provider" | "model" | "both", signal?: AbortSignal) =>
      follow<Answer>(
        app.hold(
          {
            provider: uses === "model" ? skip : everyone,
            model: uses === "provider" ? skip : everyone,
          },
          signal === undefined ? {} : { signal },
        ),
      );
    hold("provider");
    hold("model");
    await pass(1);
    const leaves = new AbortController();
    hold("provider", leaves.signal);
    hold("model");
    await pass(1);
    const waits = hold("both");
    await pass(500);
    // Now it is in front at the first one, which stays full.
    leaves.abort();
    await pass(2 * SECOND);
    expect(waits).toMatchObject({ answer: { ok: false, limit: "provider" }, afterMs: SECOND });
  });

  it("begins a block for whoever goes on asking, also while others wait", async () => {
    const block = { for: { minutes: 10 } };
    const app = defineLimits(
      { model: openWork(1), perUser: rate(1, { minutes: 1 }, { block }) },
      quiet,
    );
    const who = { model: everyone, perUser: "ada" };
    ask(app, "bob", MINUTE);
    const other = ask(app, "cy", MINUTE);
    await pass(1);
    void (await app.take({ perUser: "ada" })).ok;
    const refused = follow<Answer>(app.hold(who));
    await pass(1);
    expect(refused.answer).toMatchObject({ ok: false, limit: "perUser" });
    expect(refused.answer?.retryAfterMs).toBeGreaterThan(9 * MINUTE);
    expect(other.answer).toBeUndefined();
  });

  it("asks at once when the line it had to go behind is gone", async () => {
    const store = new BreakableStore();
    const app = appWith(concurrency(1), openWork(1), store);
    ask(app, "bob", 100);
    await pass(1);
    const leaves = new AbortController();
    void app.hold({ model: everyone, perUser: "cy" }, { signal: leaves.signal });
    await pass(97);
    store.answersAfterMs = 10;
    const ada = ask(app, "ada", 0);
    store.answersAfterMs = 0;
    leaves.abort();
    await pass(20);
    expect(ada.answer?.ok).toBe(true);
  });

  it("starts no timer below 0 when somebody goes behind others after the wait is over", async () => {
    const store = new BreakableStore();
    const model = concurrency(1, { overLimit: { waitUpTo: { milliseconds: 100 } } });
    const app = defineLimits({ perUser: rate(50, { minutes: 1 }), model }, { ...quiet, store });
    const ask = (perUser: string) => follow<Answer>(app.hold({ perUser, model: everyone }));
    const started = vi.spyOn(globalThis, "setTimeout");
    ask("ada");
    await pass(1);
    ask("ada");
    await pass(0);
    store.answersAfterMs = 400;
    const bob = ask("bob");
    await pass(90);
    store.answersAfterMs = 0;
    ask("ada");
    await pass(SECOND);
    const times = started.mock.calls.map(([, ms = 0]) => ms);
    started.mockRestore();
    expect(bob.answer?.reason).toBe("OVER_LIMIT");
    expect(Math.min(...times)).toBeGreaterThanOrEqual(0);
  });

  it("refuses whoever is looked at while the app closes", async () => {
    const store = new BreakableStore();
    const app = appWith(openWork(1), openWork(1), store);
    void app.hold({ model: everyone, perUser: "bob" });
    await pass(1);
    store.answersAfterMs = 10;
    const asked = [1, 2].map(() => ask(app, "ada"));
    await pass(5);
    void app.close({ within: { seconds: 1 } });
    await pass(5);
    expect(asked.map(({ answer }) => answer?.reason)).toEqual(["CLOSING", "CLOSING"]);
  });

  it("asks the store nothing more for those who wait when the app closes", async () => {
    const store = new BreakableStore();
    const app = defineLimits({ perUser: openWork(1) }, { ...quiet, store });
    void app.hold({ perUser: "ada" });
    await pass(1);
    const asked = [1, 2, 3].map(() => follow<Answer>(app.hold({ perUser: "ada" })));
    await pass(1);
    const before = store.calls.length;
    void app.close({ within: { seconds: 1 } });
    await pass(0);
    expect(countOf(asked, (answer) => answer?.reason === "CLOSING")).toBe(3);
    expect(store.calls.slice(before)).toEqual([]);
  });

  it("knows a used up quota also after a look when the store goes away", async () => {
    const store = new BreakableStore();
    const limits = { model: openWork(1), perUser: quota(3, Every.MONTH) };
    const [here, there] = [1, 2].map(() =>
      defineLimits(limits, { ...quiet, store: store.forOtherProcess() }),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    for (let i = 0; i < 3; i++) await there.hold({ model: skip, perUser: "ada" });
    const run = (user: string, ms: number) =>
      follow<Answer>(here.run({ model: everyone, perUser: user }, () => sleep(ms)));
    run("bob", 700);
    run("cy", 10);
    await pass(1);
    // Somebody waits at the shared limit, so this is only a look.
    run("ada", 0);
    await pass(1);
    store.network = Network.NO_CONNECTION;
    await pass(SECOND);
    const again = run("ada", 0);
    await pass(SECOND);
    expect(again.answer).toMatchObject({ ok: false, limit: "perUser" });
  });

  it.each([
    { what: "refuses everybody", away: { whenStoreDown: StoreDown.REFUSE }, says: [false, false] },
    {
      what: "lets everybody through",
      away: { whenStoreDown: StoreDown.ALLOW },
      says: [undefined, undefined],
    },
    {
      what: "counts in the process",
      away: { whenStoreDown: { countInProcess: 1 } },
      says: [false, false],
    },
  ])("goes by what the process knows while the store is away: a limit that $what", async (row) => {
    const store = new BreakableStore();
    store.network = Network.NO_CONNECTION;
    const perUser = rate(5, { minutes: 1 }, row.away);
    const app = defineLimits({ model: openWork(1), perUser }, { ...quiet, store });
    const run = (user: string | typeof skip) =>
      follow<Answer>(app.run({ model: everyone, perUser: user }, () => sleep(MINUTE)));
    for (let i = 0; i < 2; i++) run(skip);
    await pass(10);
    void (await app.take({ perUser: "ada" })).ok;
    const asked = [];
    for (let i = 0; i < 2; i++) {
      asked.push(run("ada"));
      await pass(1);
    }
    expect(asked.map(({ answer }) => answer?.ok)).toEqual(row.says);
  });

  it("knows which limit is which while the store is away, when one lets everybody through", async () => {
    const store = new BreakableStore();
    store.network = Network.NO_CONNECTION;
    const free = rate(1, { minutes: 1 }, { whenStoreDown: StoreDown.ALLOW });
    const limits = { free, perUser: rate(1, { minutes: 1 }), model: openWork(1) };
    const app = defineLimits(limits, { ...quiet, store });
    const run = (user: string) =>
      follow<Answer>(app.run({ free: user, perUser: user, model: everyone }, () => sleep(MINUTE)));
    run("bob");
    run("cy");
    void (await app.take({ perUser: "ada" })).ok;
    await pass(1);
    const refused = run("ada");
    await pass(1);
    expect(refused.answer).toMatchObject({ ok: false, limit: "perUser" });
  });

  it("tells how long the store took for a look", async () => {
    const store = new BreakableStore();
    store.answersAfterMs = 10;
    const decisions: Decision[] = [];
    const observe = [{ decision: (one: Decision) => void decisions.push(one) }];
    const app = defineLimits(
      { model: openWork(1), perUser: concurrency(1, upTo(1)), perDay: rate(1, { days: 1 }) },
      { ...quiet, store, observe },
    );
    const hold = (perUser: string | typeof skip, perDay: string | typeof skip = skip) =>
      void app.hold({ model: everyone, perUser, perDay });
    hold("bob");
    await pass(20);
    hold("ada");
    await pass(20);
    void app.hold({ model: skip, perUser: skip, perDay: "cy" });
    await pass(20);
    hold(skip, "cy");
    await pass(20);
    expect(decisions.at(-1)).toMatchObject({ ok: false, waitedMs: 0, storeMs: 10 });
  });

  it("asks the store nothing for those who find the line full", async () => {
    const store = new BreakableStore();
    const app = appWith(openWork(1), openWork(1), store);
    ask(app, "bob", MINUTE);
    await pass(1);
    for (let i = 0; i < 10; i++) ask(app, `early-${i}`);
    await pass(1);
    const before = store.calls.length;
    const late = Array.from({ length: 20 }, (_, i) => ask(app, `late-${i}`));
    await pass(1);
    expect(
      countOf(late, (answer) => answer?.ok === false && answer.reason === "TOO_MANY_WAITING"),
    ).toBe(20);
    expect(store.calls.length - before).toBe(0);
  });

  it("costs the store one question for all of a caller who is over its own limit", async () => {
    const store = new BreakableStore();
    const limits = { model: openWork(1), perUser: rate(1, { minutes: 1 }) };
    const app = defineLimits(limits, { ...quiet, store });
    ask(app, "bob", MINUTE);
    ask(app, "cy", MINUTE);
    await pass(1);
    void (await app.take({ perUser: "ada" })).ok;
    const before = store.calls.length;
    const refused = [];
    for (let i = 0; i < 20; i++) {
      refused.push(ask(app, "ada"));
      await pass(1);
    }
    expect(countOf(refused, isRefusedAtOwn)).toBe(20);
    expect(store.calls.length - before).toBe(1);
  });

  it.each([
    { what: "the caller's own limit", who: { perUser: "ada", model: everyone } },
    { what: "the shared limit", who: { model: everyone, perUser: "ada" } },
  ])(
    "costs nothing more for those who wait at their own, when $what is named first",
    async ({ who }) => {
      const store = new BreakableStore();
      const app = appWith(openWork(1), openWork(1), store);
      ask(app, "bob", MINUTE);
      await pass(1);
      for (let i = 0; i < 2; i++) ask(app, "ada");
      await pass(1);
      const before = store.calls.length;
      const leaves = new AbortController();
      const asked = Array.from({ length: 8 }, () =>
        follow(app.hold(who, { signal: leaves.signal })),
      );
      await pass(1);
      leaves.abort();
      await pass(1);
      expect(asked.filter(({ answer }) => answer !== undefined)).toHaveLength(8);
      expect(store.calls.length - before).toBe(0);
    },
  );

  it("asks for each of a caller about three times: when it comes, for its own limit and for the shared one", async () => {
    const store = new BreakableStore();
    const app = appWith(openWork(2), openWork(1), store);
    ask(app, "bob", 100);
    await pass(1);
    const asked = Array.from({ length: 8 }, () => ask(app, "ada", 100));
    await pass(5 * SECOND);
    expect(countOf(asked, (answer) => answer?.ok === true)).toBe(8);
    expect(store.calls.filter((call) => call === "check").length).toBeLessThan(30);
  });
});

describe("attempts that are undecided", () => {
  it.each([
    ["memory", () => memory()],
    ["another store", () => new BreakableStore()],
  ])(
    "refuse whoever waits for them with its longest wait and all its limits, over %s",
    async (_, open) => {
      const overLimit = { waitUpTo: { seconds: 5 } };
      const limits = defineLimits(
        {
          signIns: failures(1, { seconds: 10 }, { overLimit }),
          perUser: rate(1, { minutes: 1 }, { overLimit }),
          perApp: rate(9, { minutes: 1 }),
        },
        { store: open(), ...quiet },
      );
      const attempt = await holdNow(limits.hold({ signIns: "ada" }));
      const asked = follow<Answer>(limits.hold({ signIns: "ada", perUser: "ada", perApp: "app" }));
      await pass(10);
      await limits.take({ perUser: "ada" });
      await attempt.end({ failed: true });
      await pass(10);
      // Whoever comes back when the attempts are forgotten would be refused again.
      expect(asked.answer).toMatchObject({
        limit: "perUser",
        retryAfterMs: expect.closeTo(MINUTE, -3),
        limits: { signIns: { left: 0 }, perUser: { left: 0 }, perApp: { left: 9 } },
      });
    },
  );

  it("wait for the ones before them, so many right passwords at once all get in", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ signIns: failures(5, { minutes: 15 }) }, { store, ...quiet });
    const signIn = (isRight: boolean) =>
      follow<Answer>(
        limits.run(
          { signIns: "office" },
          () => new Promise<boolean>((resolve) => setTimeout(() => resolve(isRight), 100)),
          { failed: (right) => !right },
        ),
      );
    const right = Array.from({ length: 15 }, () => signIn(true));
    await pass(SECOND);
    expect(right.filter(({ answer }) => answer?.ok)).toHaveLength(15);
    const before = store.checks.length;
    const wrong = Array.from({ length: 15 }, () => signIn(false));
    await pass(200);
    expect(wrong.filter(({ answer }) => answer?.ok)).toHaveLength(5);
    // Five real failures are there now, so nobody goes on waiting for the outcome of others.
    expect(Math.max(...wrong.map(({ afterMs = Number.NaN }) => afterMs))).toBeLessThan(110);
    // Each asks when it comes, and the one in front whenever an attempt has ended. The last answer holds for all.
    expect(store.checks).toHaveLength(before + 15 + 5);
    expect(wrong.at(-1)?.answer).toMatchObject({
      ok: false,
      retryAfterMs: expect.closeTo(HOUR / 4, -3),
    });
  });

  it("give up after two seconds when the ones before them still run, and are told no time", async () => {
    const limits = defineLimits({ signIns: failures(5, { minutes: 15 }) }, quiet);
    for (let i = 0; i < 5; i++) await holdNow(limits.hold({ signIns: "ada" }));
    const waits = follow<Answer>(limits.hold({ signIns: "ada" }));
    await pass(2 * SECOND);
    expect(waits).toMatchObject({ answer: { ok: false, reason: "OVER_LIMIT" }, afterMs: 2000 });
    expect(waits.answer).not.toHaveProperty("retryAfterMs");
  });

  it("are refused together when real failures fill the limit, but for those whose limit was raised", async () => {
    let size = 2;
    const signIns = failures(() => size, { minutes: 15 }, { fallback: 2, ...upTo(5) });
    const limits = defineLimits({ signIns }, quiet);
    const hold = () => limits.hold({ signIns: "ada" });
    const underWay = [await holdNow(hold()), await holdNow(hold())];
    const waits = [follow<Answer>(hold()), follow<Answer>(hold())];
    await pass(1);
    size = 3;
    const raised = follow<Answer>(hold());
    await pass(1);
    expect(raised.answer).toBeUndefined();
    for (const work of underWay) await work.end({ failed: true });
    await pass(1);
    expect(waits.map(({ answer }) => answer?.reason)).toEqual(["OVER_LIMIT", "OVER_LIMIT"]);
    expect(raised.answer?.ok).toBe(true);
  });

  it("aren't refused by the failures of others once they have asked under an override", async () => {
    let override: Override | undefined;
    const store = new BreakableStore();
    const limits = defineLimits(
      { signIns: failures(1, { hours: 1 }, upTo(30)), calls: rate(100, { minutes: 1 }) },
      { store, override: () => override, ...quiet },
    );
    const signIn = () => limits.hold({ signIns: "ada", calls: skip });
    const first = await holdNow(signIn());
    const waits = follow<Answer>(signIn());
    await pass(1);
    override = Override.LOG_ONLY;
    store.answersAfterMs = 50;
    // Any request reads the override.
    void limits.hold({ signIns: skip, calls: "bob" });
    await pass(1);
    store.answersAfterMs = 0;
    override = undefined;
    await first.end({ failed: true });
    expect(await signIn()).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    expect(waits.answer).toBeUndefined();
    await pass(50);
    expect(waits.answer?.ok).toBe(true);
  });

  it("are refused as soon as another process has seen the failures", async () => {
    const store = new BreakableStore();
    const [here, there] = [1, 2].map(() =>
      defineLimits(
        { signIns: failures(5, { minutes: 15 }) },
        { store: store.forOtherProcess(), ...quiet },
      ),
    );
    if (here === undefined || there === undefined) throw new Error("There are two processes");
    const open = await Promise.all(Array.from({ length: 5 }, () => there.hold({ signIns: "ada" })));
    const waits = follow<Answer>(here.hold({ signIns: "ada" }));
    await pass(10);
    expect(waits.answer).toBeUndefined();
    for (const held of open) if (held.ok) await held.end({ failed: true });
    await pass(500);
    expect(waits.answer).toMatchObject({ ok: false, retryAfterMs: expect.closeTo(HOUR / 4, -3) });
  });
});

describe("how many of one caller wait where all share the limit", () => {
  const day = { days: 1 };
  /** All places of `model` are taken, so everybody who asks from now on has to wait. */
  async function fullModel(
    maxWaiting: { perCaller?: number; total?: number } | undefined,
    { size = 1, store = new BreakableStore() } = {},
  ) {
    const overLimit = { waitUpTo: { minutes: 1 }, ...(maxWaiting && { maxWaiting }) };
    const limits = defineLimits(
      {
        perUser: rate(1000, day),
        perTeam: rate(1000, day),
        own: concurrency(1, upTo(60)),
        model: concurrency(size, { overLimit }),
      },
      { ...quiet, store },
    );
    const works = await Promise.all(
      Array.from({ length: size }, () => holdNow(limits.hold({ model: everyone }))),
    );
    const hold = limits.hold as (who: object) => Promise<Answer>;
    const ask = (who: object) => follow<Answer>(hold({ ...who, model: everyone }));
    const askTimes = (times: number, who: object) => Array.from({ length: times }, () => ask(who));
    return { limits, works, ask, askTimes, store };
  }
  const waiting = (asked: readonly Followed<Answer>[]) =>
    asked.filter(({ answer }) => answer === undefined).length;

  it("lets so many of one caller wait, and there is room for the others", async () => {
    const { ask, askTimes, store } = await fullModel({ perCaller: 3 });
    const ada = askTimes(3, { perUser: "ada" });
    await pass(0);
    const calls = store.calls.length;
    const more = askTimes(20, { perUser: "ada" });
    await pass(0);
    expect(waiting(ada)).toBe(3);
    for (const { answer } of more)
      expect(answer).toMatchObject({ ok: false, reason: "TOO_MANY_WAITING", limit: "model" });
    // Nobody has to ask the store about that.
    expect(store.calls).toHaveLength(calls);
    const bob = ask({ perUser: "bob" });
    await pass(0);
    expect(bob.answer).toBeUndefined();
  });

  it("tells an observer only of that limit, since nobody asked the others", async () => {
    const decisions: Decision[] = [];
    const observe = [{ decision: (one: Decision) => void decisions.push(one) }];
    const wait = { waitUpTo: { seconds: 5 }, maxWaiting: { perCaller: 1 } };
    const limits = { perUser: rate(9, day), model: concurrency(1, { overLimit: wait }) };
    const app = defineLimits(limits, { ...quiet, observe });
    for (let i = 0; i < 3; i++) {
      void app.hold({ perUser: "ada", model: everyone });
      await pass(1);
    }
    expect(decisions.map(({ reason }) => reason)).toEqual([undefined, "TOO_MANY_WAITING"]);
    expect(decisions.at(-1)?.limits).toEqual([
      { name: "model", outcome: "REFUSED", who: everyone, cost: 1, state: { size: 1, left: 0 } },
    ]);
  });

  it("takes a new one of the caller when one has got in, and when one has left", async () => {
    const { limits, works, ask, askTimes } = await fullModel({ perCaller: 2 });
    const leaving = new AbortController();
    const who = { perUser: "ada", model: everyone } as const;
    const left = follow<Answer>(limits.hold(who, { signal: leaving.signal }));
    ask({ perUser: "ada" });
    await pass(0);
    leaving.abort();
    await pass(0);
    expect(left.answer).toMatchObject({ ok: false });
    const inItsPlace = askTimes(2, { perUser: "ada" });
    await pass(0);
    expect(waiting(inItsPlace)).toBe(1);
    await works[0]?.end();
    await pass(0);
    const next = askTimes(2, { perUser: "ada" });
    await pass(0);
    expect(waiting(next)).toBe(1);
  });

  it("counts whoever waits at a limit of their own first, and refuses nobody for it later", async () => {
    const { askTimes, works, limits } = await fullModel({ perCaller: 3 }, { size: 5 });
    await works[0]?.end();
    const own = await holdNow(limits.hold({ own: "ada" }));
    // There is room at `model`, but none at `own`.
    const asked = askTimes(5, { own: "ada" });
    await pass(0);
    expect(waiting(asked)).toBe(3);
    await holdNow(limits.hold({ model: everyone }));
    await own.end();
    await pass(300);
    // They go on into the line at `model`, and none of them is refused there.
    expect(waiting(asked)).toBe(3);
    await pass(2 * MINUTE);
    const again = askTimes(5, { own: "ada" });
    await pass(0);
    expect([waiting(asked), waiting(again)]).toEqual([0, 3]);
  });

  it("lets in whoever has room, however many of the same caller wait elsewhere", async () => {
    const { ask, askTimes, works, limits } = await fullModel({ perCaller: 3 }, { size: 5 });
    for (const work of works.slice(0, 2)) await work.end();
    await holdNow(limits.hold({ own: "ada" }));
    const elsewhere = askTimes(3, { own: "ada" });
    await pass(0);
    const comes = ask({ perUser: "ada" });
    await pass(0);
    expect(waiting(elsewhere)).toBe(3);
    expect(comes.answer?.ok).toBe(true);
  });

  it("counts at each of two such limits on its own", async () => {
    const shared = () => concurrency(1, upTo(5, 3));
    const app = defineLimits({ own: rate(9, day), model: shared(), provider: shared() }, quiet);
    await holdNow(app.hold({ model: everyone, provider: everyone }));
    const who = { own: "ada", model: everyone, provider: everyone } as const;
    const asked = Array.from({ length: 5 }, () => follow<Answer>(app.hold(who)));
    await pass(0);
    expect(waiting(asked)).toBe(3);
  });

  it("counts at a limit that each caller has only those who wait there", async () => {
    const app = defineLimits(
      { own: concurrency(5, upTo(5, 1)), model: concurrency(1, upTo(5)) },
      quiet,
    );
    await holdNow(app.hold({ model: everyone }));
    const asked = Array.from({ length: 4 }, () =>
      follow<Answer>(app.hold({ own: "ada", model: everyone })),
    );
    await pass(0);
    expect(waiting(asked)).toBe(4);
  });

  it.each([
    { over: "memory", open: () => memory() },
    { over: "a shared store", open: () => new BreakableStore() },
  ])(
    "says no time to come back when it isn't the limit with the time that is full, over $over",
    async ({ open }) => {
      const pace = rate(1, { minutes: 1 }, { burst: 1, overLimit: { waitUpTo: { minutes: 5 } } });
      const app = defineLimits(
        { pace, model: concurrency(5, upTo(5, 1)) },
        { ...quiet, store: open() },
      );
      await holdNow(app.hold({ pace: "ada" }));
      const [first, second] = [1, 2].map(() =>
        follow<Answer>(app.hold({ pace: "ada", model: everyone })),
      );
      await pass(0);
      expect(first?.answer).toBeUndefined();
      expect(second?.answer).toMatchObject({ reason: "TOO_MANY_WAITING", limit: "model" });
      expect(second?.answer?.retryAfterMs).toBeUndefined();
    },
  );

  it.each([0, 4])(
    "tells a caller with too many when all who wait have got in, at a rate, also when %i of them give up",
    async (leave) => {
      const overLimit = { waitUpTo: { minutes: 1 }, maxWaiting: { perCaller: 3 } };
      const app = defineLimits(
        { perUser: rate(1000, day), api: rate(5, { seconds: 1 }, { overLimit }) },
        quiet,
      );
      const leaving = new AbortController();
      const ask = (perUser: string, options?: { signal: AbortSignal }) =>
        follow<Answer>(app.take({ perUser, api: everyone }, options));
      for (let i = 0; i < 15; i++) ask(`user ${i}`, i >= 15 - leave ? leaving : undefined);
      for (let i = 0; i < 3; i++) ask("ada");
      await pass(1);
      const fourth = ask("ada");
      await pass(1);
      // Thirteen wait, and five get in each second.
      expect(fourth.answer).toMatchObject({ reason: "TOO_MANY_WAITING", limit: "api" });
      expect(fourth.answer?.retryAfterMs).toBeCloseTo(3000, -2);
      leaving.abort();
      await pass(fourth.answer?.retryAfterMs ?? 0);
      const again = ask("ada");
      await pass(1);
      expect(again.answer?.ok).toBe(true);
    },
  );

  it("still asks a limit that blocks, since only a refusal there begins the block", async () => {
    const perUser = rate(1, { hours: 1 }, { block: { for: { hours: 5 } } });
    const app = defineLimits({ perUser, model: concurrency(1, upTo(60, 1)) }, quiet);
    await holdNow(app.hold({ model: everyone }));
    void app.hold({ perUser: "ada", model: everyone });
    await pass(1);
    void (await app.take({ perUser: "ada" })).ok;
    const refused = await app.hold({ perUser: "ada", model: everyone });
    expect(refused).toMatchObject({ ok: false, limit: "perUser" });
    const next: Answer = await app.take({ perUser: "ada" });
    expect(next.retryAfterMs).toBeGreaterThan(4 * HOUR);
  });

  it("takes two different names of one call for one caller", async () => {
    const { askTimes } = await fullModel({ perCaller: 3, total: 1000 });
    for (const perTeam of ["acme", "blue", "core", "dusk", "east", "fern"]) {
      const [ada, bob] = ["ada", "bob"].map((perUser) => askTimes(5, { perUser, perTeam }));
      await pass(0);
      expect([waiting(ada ?? []), waiting(bob ?? [])]).toEqual([3, 3]);
    }
  });

  it("takes the same name at two limits for the same person", async () => {
    const { askTimes } = await fullModel({ perCaller: 3 });
    const asked = [
      ...askTimes(2, { perUser: "ada", perTeam: "ada" }),
      ...askTimes(5, { perUser: "ada" }),
    ];
    await pass(0);
    expect(waiting(asked)).toBe(3);
  });

  it("doesn't mind in which order a call names its limits", async () => {
    const { limits } = await fullModel({ perCaller: 3 });
    const asked = [
      ...Array.from({ length: 3 }, () =>
        limits.hold({ perUser: "ada", perTeam: "acme", model: everyone }),
      ),
      ...Array.from({ length: 3 }, () =>
        limits.hold({ perTeam: "acme", model: everyone, perUser: "ada" }),
      ),
    ].map((one) => follow<Answer>(one));
    await pass(0);
    expect(waiting(asked)).toBe(3);
  });

  it.each([
    ["names nobody", {}],
    ["says that nobody is meant", { perUser: skip }],
  ])("takes any number when the call %s", async (_, who) => {
    const { askTimes } = await fullModel({ perCaller: 3 });
    const asked = askTimes(15, who);
    await pass(0);
    expect(waiting(asked)).toBe(10);
  });

  it.each([
    [undefined, 10],
    [{ total: 4 }, 4],
    [{ total: 25 }, 25],
    [{ perCaller: 3 }, 10],
    // The line is as long as one caller may need it.
    [{ perCaller: 30 }, 30],
    [{ perCaller: 30, total: 40 }, 40],
    [{ perCaller: 5, total: 5 }, 5],
  ])("lets with %j so many wait altogether: %i", async (maxWaiting, waits) => {
    const { ask } = await fullModel(maxWaiting);
    const asked = Array.from({ length: 50 }, (_, i) => ask({ perUser: `user ${i}` }));
    await pass(0);
    expect(waiting(asked)).toBe(waits);
  });

  it("keeps nothing about a caller of whom nobody waits any more", async () => {
    const { askTimes } = await fullModel({ perCaller: 3, total: 1000 });
    const asked = askTimes(3, { perUser: "ada" });
    await pass(MINUTE);
    expect(waiting(asked)).toBe(0);
    const again = askTimes(4, { perUser: "ada" });
    await pass(0);
    expect(waiting(again)).toBe(3);
  });
});

describe("callers who take turns", () => {
  const minute = { waitUpTo: { minutes: 1 } } as const;
  const turns = { ...minute, takeTurns: true } as const;
  /** One place that is taken, and who gets in after that, one after the other. */
  async function oneByOne(takeTurns = true) {
    const model = concurrency(1, {
      overLimit: { ...minute, maxWaiting: { total: 1000 }, takeTurns },
    });
    const limits = defineLimits({ perUser: rate(1000, { days: 1 }), model }, quiet);
    let work = await holdNow(limits.hold({ model: everyone }));
    const order: string[] = [];
    const ask = (name: string, options?: { signal?: AbortSignal }) => {
      const [user = ""] = name.split(" ");
      const perUser = user === "nobody" ? skip : user;
      const asked = limits.hold({ perUser, model: everyone }, options);
      void asked.then((held) => {
        if (!held.ok) return;
        order.push(name);
        work = held;
      });
    };
    const next = async () => {
      await work.end();
      await pass(1);
    };
    return { limits, ask, next, order };
  }

  it("lets in one of everybody first, then the second ones, however many one caller sends", async () => {
    const { ask, next, order } = await oneByOne();
    for (const name of ["ada 1", "ada 2", "ada 3", "ada 4"]) ask(name);
    await pass(1);
    for (const name of ["bob 1", "cy 1", "bob 2"]) ask(name);
    await pass(1);
    for (let i = 0; i < 7; i++) await next();
    expect(order).toEqual(["ada 1", "bob 1", "cy 1", "ada 2", "bob 2", "ada 3", "ada 4"]);
  });

  it("keeps the order of arrival when the app says nothing", async () => {
    const { ask, next, order } = await oneByOne(false);
    for (const name of ["ada 1", "ada 2", "bob 1"]) ask(name);
    await pass(1);
    for (let i = 0; i < 3; i++) await next();
    expect(order).toEqual(["ada 1", "ada 2", "bob 1"]);
  });

  it("lets somebody new in with the next turns of those who wait, and before their later ones", async () => {
    const { ask, next, order } = await oneByOne();
    for (const name of ["ada 1", "ada 2", "ada 3", "bob 1", "bob 2", "bob 3"]) ask(name);
    await pass(1);
    await next();
    ask("cy 1");
    await pass(1);
    for (let i = 0; i < 6; i++) await next();
    expect(order).toEqual(["ada 1", "bob 1", "ada 2", "bob 2", "cy 1", "ada 3", "bob 3"]);
  });

  it("lets in by arrival those who have one request at a time, however many new ones keep coming", async () => {
    const { ask, next, order } = await oneByOne();
    const asked: string[] = [];
    const comes = (name: string) => {
      asked.push(name);
      ask(name);
    };
    const ofAda = (names: readonly string[]) => names.filter((name) => name.startsWith("ada"));
    // Two come for each one that gets in, and ada asks again as soon as she has had her turn.
    for (let i = 0; i < 40; i++) {
      comes(`user${i} 1`);
      if (ofAda(order).length === ofAda(asked).length) comes(`ada ${i}`);
      await pass(1);
      await next();
    }
    expect(ofAda(order).length).toBeGreaterThan(3);
    expect(order).toEqual(asked.slice(0, order.length));
  });

  it("takes no turn away from somebody who has given up", async () => {
    const { ask, next, order } = await oneByOne();
    const leaving = new AbortController();
    ask("bob 1");
    await pass(1);
    for (const name of ["ada 1", "ada 2", "ada 3"]) ask(name, { signal: leaving.signal });
    ask("bob 2");
    await pass(1);
    leaving.abort();
    await pass(1);
    ask("ada 4");
    await pass(1);
    for (let i = 0; i < 3; i++) await next();
    expect(order).toEqual(["bob 1", "ada 4", "bob 2"]);
  });

  it("keeps the turn of somebody who reloads a page, when the old request ends after the new one came", async () => {
    const { ask, next, order } = await oneByOne();
    for (const name of ["bob 1", "bob 2", "bob 3"]) ask(name);
    let last = new AbortController();
    ask("ada 1", { signal: last.signal });
    for (let i = 2; i <= 5; i++) {
      const before = last;
      last = new AbortController();
      ask(`ada ${i}`, { signal: last.signal });
      await pass(1);
      before.abort();
      await pass(1);
    }
    for (let i = 0; i < 4; i++) await next();
    expect(order).toEqual(["bob 1", "ada 5", "bob 2", "bob 3"]);
  });

  it("serves an AI app, where each user has one answer at a time and all share the model", async () => {
    const waitUpTo = { seconds: 15 };
    const limits = defineLimits(
      {
        perUser: concurrency(1, { overLimit: { waitUpTo } }),
        model: concurrency(2, {
          overLimit: { waitUpTo, maxWaiting: { perCaller: 3, total: 40 }, takeTurns: true },
        }),
      },
      quiet,
    );
    const begun: string[] = [];
    /** The model takes so long for this answer. The next request comes a moment later. */
    const answer = async (user: string, prompt: number, ms: number) => {
      const asked = follow(
        limits.run({ perUser: user, model: everyone }, async () => {
          begun.push(`${user} ${prompt}`);
          await new Promise((done) => setTimeout(done, ms));
        }),
      );
      await pass(1);
      return asked;
    };
    await answer("cy", 1, 1000);
    await answer("dan", 1, 1100);
    await answer("ada", 1, 1000);
    await answer("ada", 2, 100);
    await answer("ada", 3, 100);
    const fourth = await answer("ada", 4, 100);
    await answer("bob", 1, 100);
    await answer("bob", 2, 1000);
    await answer("bob", 3, 100);
    await answer("eve", 1, 100);
    await pass(SECOND);
    await answer("flo", 1, 100);
    await pass(5 * SECOND);
    expect(fourth.answer).toMatchObject({ reason: "TOO_MANY_WAITING", limit: "model" });
    // Eve comes before the first turns begin, so she is in before anybody's second one. Flo comes after that, and is in
    // before anybody's third. The second one of ada waits for her first, and goes before her third.
    const first = ["cy 1", "dan 1", "ada 1", "bob 1", "eve 1"];
    expect(begun).toEqual([...first, "bob 2", "flo 1", "ada 2", "ada 3", "bob 3"]);
  });

  it("lets in somebody new at once who stands before everybody else and needs less", async () => {
    const tokens = rate(100, { seconds: 10 }, { counts: "tokens", burst: 100, overLimit: turns });
    const own = concurrency(1, { overLimit: minute });
    const limits = defineLimits({ perUser: rate(1000, { days: 1 }), own, tokens }, quiet);
    const ask = async (user: string, cost: number, ownAs: string | typeof skip = skip) => {
      const who = { perUser: user, own: ownAs, tokens: everyone };
      const asked = follow<Answer>(limits.hold(who, { cost: { tokens: cost } }));
      await pass(1);
      return asked;
    };
    await ask("cy", 100);
    const ada = [await ask("ada", 10, "ada"), await ask("ada", 50)];
    // The turn of ada's first one comes after a second. But then her own limit is full, so it waits for that.
    await holdNow(limits.hold({ own: "ada" }));
    await pass(3 * SECOND);
    expect(ada.map(({ answer }) => answer)).toEqual([undefined, undefined]);
    expect((await ask("bob", 10)).answer?.ok).toBe(true);
  });

  it("goes on in rounds behind a large one too, with nobody who needs little before its turn", async () => {
    const memory = concurrency(10, { counts: "memory", overLimit: turns });
    const limits = defineLimits({ perUser: rate(1000, { days: 1 }), memory }, quiet);
    const order: string[] = [];
    const ask = async (name: string, cost: number, ms = 10) => {
      const [user = ""] = name.split(" ");
      const work = () => {
        order.push(name);
        return sleep(ms);
      };
      void limits.run({ perUser: user, memory: everyone }, work, { cost: { memory: cost } });
      await pass(1);
    };
    await ask("cy 1", 5, 3 * SECOND);
    for (const name of ["ada 1", "ada 2", "ada 3"]) await ask(name, 8);
    await ask("ada 4", 1);
    await pass(2 * SECOND);
    await ask("bob 1", 8);
    await ask("bob 2", 1);
    expect(order).toEqual(["cy 1"]);
    await pass(5 * SECOND);
    expect(order.slice(1)).toEqual(["ada 1", "bob 1", "ada 2", "bob 2", "ada 3", "ada 4"]);
  });

  it("puts one that comes back before the later ones of its caller, which make room for others", async () => {
    const limits = defineLimits(
      {
        perUser: rate(1000, { days: 1 }),
        own: concurrency(1, { overLimit: minute }),
        model: concurrency(1, { overLimit: turns }),
      },
      quiet,
    );
    const works = [await holdNow(limits.hold({ model: everyone }))];
    const reads = await holdNow(limits.hold({ own: "ada" }));
    const order: string[] = [];
    const ask = async (name: string, hasOwn = false) => {
      const [user = ""] = name.split(" ");
      const who = { perUser: user, own: hasOwn ? user : skip, model: everyone };
      void holdNow(limits.hold(who)).then((held) => {
        order.push(name);
        works.push(held);
      });
      await pass(1);
    };
    const next = async () => {
      await works.shift()?.end();
      await pass(1);
    };
    await ask("bob 1");
    await ask("ada 1", true);
    await ask("bob 2");
    await ask("ada 2");
    await next();
    await ask("cy 1");
    // It would be the turn of ada's first one, but her own limit is full. So it waits there, and her second one stays where it is.
    await next();
    expect(order).toEqual(["bob 1", "bob 2"]);
    await ask("bob 3");
    await reads.end();
    await pass(1);
    for (let i = 0; i < 4; i++) await next();
    expect(order.slice(2)).toEqual(["ada 1", "cy 1", "ada 2", "bob 3"]);
  });

  it("lets an earlier request in before a later one of the same caller, also right after it came back from another line", async () => {
    const limits = defineLimits(
      {
        own: concurrency(1, { overLimit: minute }),
        model: concurrency(2, { overLimit: { ...minute, takeTurns: true } }),
      },
      quiet,
    );
    const order: string[] = [];
    const works = new Map<string, { end(): Promise<void> }>();
    const ask = async (name: string, model: typeof everyone | typeof skip = everyone) => {
      const [own = ""] = name.split(" ");
      void holdNow(limits.hold({ own, model })).then((held) => {
        order.push(name);
        works.set(name, held);
      });
      await pass(1);
    };
    // Dan has the one place that he may have, so his turn at the model goes to others.
    await ask("dan 0", skip);
    for (const name of ["cy 1", "bob 1", "ada 1", "ada 2", "dan 1", "bob 2", "dan 2", "ada 3"])
      await ask(name);
    await Promise.all([works.get("cy 1")?.end(), works.get("bob 1")?.end()]);
    await pass(1);
    expect(order).toEqual(["dan 0", "cy 1", "bob 1", "ada 1", "bob 2"]);
    await works.get("ada 1")?.end();
    await pass(1);
    expect(order.slice(5)).toEqual(["ada 2"]);
  });

  it("tells whoever gives up behind others when it would have been their turn", async () => {
    const store = new BreakableStore();
    const wait = { waitUpTo: { seconds: 5 }, takeTurns: true };
    const model = rate(1, { seconds: 1 }, { burst: 1, overLimit: wait });
    const limits = defineLimits({ perUser: rate(1000, { days: 1 }), model }, { ...quiet, store });
    const ask = (perUser: string) => follow<Answer>(limits.take({ perUser, model: everyone }));
    const [, , ada] = [ask("ada"), ask("ada"), ask("ada"), ask("bob")];
    await pass(1100);
    // From now on another server is always faster, and the last answer comes after the end of the wait.
    const { check } = store;
    store.check = async (asked) => {
      const { limits: answers } = await check.call(store, asked);
      await sleep(100);
      return {
        admitted: false,
        limits: answers.map((one, at) =>
          asked.limits[at]?.name === "model"
            ? { ...one, room: false, charged: false, left: 0, waitMs: 880, mark: "" }
            : { ...one, charged: false, mark: "" },
        ),
      };
    };
    await pass(5 * SECOND);
    const { reason, retryAfterMs } = ada?.answer ?? {};
    // Bob came later, and has a turn before the third one of Ada.
    expect([ada?.afterMs, reason, retryAfterMs]).toEqual([5000, "OVER_LIMIT", 1001]);
  });

  it("counts all who name nobody as one", async () => {
    const { ask, next, order } = await oneByOne();
    for (const name of ["nobody 1", "nobody 2", "ada 1"]) ask(name);
    await pass(1);
    for (let i = 0; i < 3; i++) await next();
    expect(order).toEqual(["nobody 1", "ada 1", "nobody 2"]);
  });
});

describe("whose requests a shared line counts", () => {
  const waitUpTo = { minutes: 1 };
  const day = { days: 1 };
  /** The line that all share has no place free. */
  async function fullModel(more: object) {
    const notices: Notice[] = [];
    const wait = { waitUpTo, ...more };
    const limits = defineLimits(
      {
        perUser: rate(1000, day),
        perTeam: rate(1000, day),
        model: concurrency(1, { overLimit: wait }),
      },
      { log: (notice) => void notices.push(notice) },
    );
    await holdNow(limits.hold({ perUser: "somebody", perTeam: "somebody", model: everyone }));
    const hold = limits.hold as (who: object) => Promise<Answer>;
    const askTimes = (times: number, who: object) =>
      Array.from({ length: times }, () => follow<Answer>(hold({ ...who, model: everyone })));
    return { limits, askTimes, notices };
  }
  const waiting = (asked: readonly Followed<Answer>[]) =>
    asked.filter(({ answer }) => answer === undefined).length;

  it.each([
    ["perUser", [3, 3]],
    ["perTeam", [3, 0]],
  ])("counts by the limit that the app names: %s", async (callerFrom, waits) => {
    const { askTimes, notices } = await fullModel({ maxWaiting: { perCaller: 3 }, callerFrom });
    const ada = askTimes(5, { perUser: "ada", perTeam: "acme" });
    await pass(0);
    const bob = askTimes(5, { perUser: "bob", perTeam: "acme" });
    await pass(0);
    expect([waiting(ada), waiting(bob)]).toEqual(waits);
    expect(notices).toEqual([]);
  });

  it.each([{ maxWaiting: { perCaller: 3 } }, { takeTurns: true }])(
    "says once that a call names two callers, and what to write: %o",
    async (more) => {
      const { askTimes, notices } = await fullModel(more);
      askTimes(5, { perUser: "ada", perTeam: "acme" });
      await pass(2 * HOUR);
      askTimes(5, { perUser: "bob", perTeam: "acme" });
      await pass(0);
      expect(notices.filter(({ code }) => code === "CALLER_UNCLEAR")).toEqual([
        expect.objectContaining({
          limit: "model",
          message: expect.stringContaining(
            'perUser and perTeam, so both together count as one caller. Write whose requests are meant, such as { callerFrom: "perUser" }',
          ),
        }),
      ]);
    },
  );

  it("names every caller of a call, so it waits for one whose cost can be used", async () => {
    const notices: Notice[] = [];
    const limits = defineLimits(
      {
        model: rate(9, day, { overLimit: { waitUpTo, takeTurns: true } }),
        perUser: rate(9, day),
        perTeam: rate(9, day),
        tokens: rate(9, day, { counts: "tokens" }),
        perOrg: rate(9, day),
      },
      { log: (notice) => void notices.push(notice) },
    );
    const who = { model: everyone, perUser: "ada", perTeam: "acme", tokens: "ada", perOrg: "big" };
    const hear = async (tokens: number) => {
      void (await limits.take(who, { cost: { tokens } })).ok;
      return notices.splice(0);
    };
    expect((await hear(Number.NaN)).map(({ code }) => code)).toEqual(["COST_UNUSABLE"]);
    expect(await hear(1)).toEqual([
      expect.objectContaining({
        code: "CALLER_UNCLEAR",
        message: expect.stringContaining("at perUser and perTeam and tokens and perOrg"),
      }),
    ]);
  });

  it.each([
    ["the call names one person twice", { perCaller: 3 }, { perUser: "ada", perTeam: "ada" }],
    ["the app counts nobody on their own", { total: 40 }, { perUser: "ada", perTeam: "acme" }],
  ])("says nothing when %s", async (_, maxWaiting, who) => {
    const { askTimes, notices } = await fullModel({ maxWaiting });
    askTimes(1, who);
    await pass(0);
    expect(notices).toEqual([]);
  });

  it("says nothing about limits where it changes nothing", async () => {
    const notices: Notice[] = [];
    const counted = { waitUpTo, maxWaiting: { perCaller: 3 } };
    const limits = defineLimits(
      {
        perUser: concurrency(1, { overLimit: counted }),
        perTeam: rate(1000, day),
        model: concurrency(1, { overLimit: { ...counted, callerFrom: "perUser" } }),
        provider: concurrency(1, { overLimit: { waitUpTo } }),
      },
      { log: (notice) => void notices.push(notice) },
    );
    await limits.hold({ perUser: "ada", perTeam: "acme", model: everyone, provider: everyone });
    expect(notices).toEqual([]);
  });

  it("says once that a call doesn't name the limit of `callerFrom`, but not when it says skip", async () => {
    const own = { maxWaiting: { perCaller: 3 }, callerFrom: "perUser" };
    const { askTimes, notices } = await fullModel(own);
    askTimes(5, { perUser: skip });
    await pass(0);
    expect(notices).toEqual([]);
    const asked = askTimes(5, { perTeam: "acme" });
    askTimes(5, { perTeam: "acme" });
    await pass(0);
    // Only the length of the whole line holds for it.
    expect(waiting(asked)).toBe(5);
    expect(notices).toEqual([
      expect.objectContaining({
        code: "CALLER_UNCLEAR",
        limit: "model",
        message: expect.stringContaining('`callerFrom` is "perUser", and a call doesn\'t name'),
      }),
    ]);
  });

  it("counts the users of one team in the line of that team, which keeps its length", async () => {
    const perTeam = concurrency(1, {
      overLimit: { waitUpTo, maxWaiting: { perCaller: 3, total: 40 }, callerFrom: "perUser" },
    });
    const limits = defineLimits({ perUser: rate(1000, day), perTeam }, quiet);
    const ask = (times: number, who: { perUser: string; perTeam: string }) =>
      Array.from({ length: times }, () => follow<Answer>(limits.hold(who)));
    await holdNow(limits.hold({ perUser: "somebody", perTeam: "acme" }));
    await holdNow(limits.hold({ perUser: "somebody", perTeam: "other" }));
    const ada = ask(5, { perUser: "ada", perTeam: "acme" });
    const elsewhere = ask(5, { perUser: "ada", perTeam: "other" });
    await pass(0);
    expect([waiting(ada), waiting(elsewhere)]).toEqual([3, 3]);
    const others = [1, 2, 3, 4].map((i) => ask(3, { perUser: `user ${i}`, perTeam: "acme" }));
    await pass(0);
    expect(waiting([...ada, ...others.flat()])).toBe(10);
  });

  it("lets the users of one team take turns in the line of that team", async () => {
    const perTeam = concurrency(1, {
      overLimit: { waitUpTo, takeTurns: true, callerFrom: "perUser" },
    });
    const limits = defineLimits({ perUser: rate(1000, day), perTeam }, quiet);
    const begun: string[] = [];
    for (const perUser of ["somebody", "ada", "ada", "ada", "bob", "bob"]) {
      const work = async () => void begun.push(perUser);
      void limits.run({ perUser, perTeam: "acme" }, work);
    }
    await pass(SECOND);
    expect(begun).toEqual(["somebody", "ada", "bob", "ada", "bob", "ada"]);
  });

  it("says once that one caller fills the line while others are refused", async () => {
    const { askTimes, notices } = await fullModel({});
    askTimes(20, { perUser: "ada" });
    await pass(0);
    // Only the one who fills it is refused so far.
    expect(notices).toEqual([]);
    for (let i = 0; i < 3; i++) {
      await pass(SECOND);
      askTimes(3, { perUser: "bob" });
    }
    await pass(0);
    expect(notices).toEqual([
      expect.objectContaining({
        code: "CALLER_FILLS_LINE",
        limit: "model",
        message: expect.stringContaining("10 of the 10 requests that wait are of one caller"),
      }),
    ]);
  });

  it("says so also when somebody else is refused right behind the one who fills it", async () => {
    const { askTimes, notices } = await fullModel({});
    askTimes(60, { perUser: "ada" });
    askTimes(1, { perUser: "bob" });
    await pass(0);
    expect(notices).toMatchObject([{ code: "CALLER_FILLS_LINE", limit: "model" }]);
  });

  it("looks again after a second, so it sees who fills the line only later", async () => {
    const { limits, askTimes, notices } = await fullModel({});
    askTimes(5, { perUser: "ada" });
    askTimes(4, { perUser: "eve" });
    const leaves = new AbortController();
    void limits.hold({ perUser: "eve", model: everyone }, { signal: leaves.signal });
    await pass(0);
    askTimes(1, { perUser: "bob" });
    await pass(0);
    leaves.abort();
    askTimes(1, { perUser: "ada" });
    await pass(SECOND);
    expect(notices).toEqual([]);
    askTimes(1, { perUser: "bob" });
    await pass(0);
    expect(notices).toMatchObject([
      { message: expect.stringContaining("6 of the 10 requests that wait are of one caller") },
    ]);
  });

  it("says so within a second when one caller sends without a pause", async () => {
    const told: number[] = [];
    const model = concurrency(5, { overLimit: { waitUpTo: { seconds: 5 } } });
    const limits = defineLimits(
      { perUser: rate(100_000, day), model },
      { log: () => void told.push(performance.now()) },
    );
    const refused: number[] = [];
    const ask = async (perUser: string) => {
      const work = () => new Promise((resolve) => setTimeout(resolve, 20));
      const { ok } = await limits.run({ perUser, model: everyone }, work);
      if (!ok && perUser !== "ada") refused.push(performance.now());
    };
    for (let ms = 0; ms < 3 * SECOND; ms++) {
      void ask("ada");
      if (ms % 50 === 25) void ask(`visitor ${ms}`);
      await pass(1);
    }
    expect(told).toHaveLength(1);
    expect((told[0] ?? 0) - (refused[0] ?? 0)).toBeLessThanOrEqual(SECOND);
  });

  it("says nothing in the line of one team about who fills the line of another", async () => {
    const notices: Notice[] = [];
    const perTeam = concurrency(1, {
      overLimit: { waitUpTo, maxWaiting: { total: 22 }, callerFrom: "perUser" },
    });
    const limits = defineLimits(
      { perUser: rate(1000, day), perTeam },
      { log: (notice) => void notices.push(notice) },
    );
    const ask = (times: number, perUser: string, team: string) => {
      for (let i = 0; i < times; i++) void limits.hold({ perUser, perTeam: team });
    };
    // In each of these two one works, and ten fill the line.
    ask(12, "ada", "acme");
    for (let i = 0; i < 12; i++) ask(1, `user ${i}`, "blue");
    await pass(SECOND);
    // Two more may wait at this limit. So nobody else gets into this line, although it is short.
    ask(3, "eve", "red");
    ask(1, "bob", "red");
    await pass(0);
    expect(notices).toEqual([]);
    ask(1, "bob", "acme");
    await pass(0);
    expect(notices).toMatchObject([{ code: "CALLER_FILLS_LINE", limit: "perTeam" }]);
  });

  it("says nothing about a full line that a caller has alone", async () => {
    const notices: Notice[] = [];
    const limits = defineLimits(
      { perUser: concurrency(1, { overLimit: { waitUpTo } }), perTeam: rate(1000, day) },
      { log: (notice) => void notices.push(notice) },
    );
    for (let i = 0; i < 11; i++) void limits.hold({ perUser: "ada", perTeam: "acme" });
    await pass(0);
    expect(await limits.hold({ perUser: "ada", perTeam: "blue" })).toMatchObject({
      reason: "TOO_MANY_WAITING",
      limit: "perUser",
    });
    expect(notices).toEqual([]);
  });

  const upToTen = { maxWaiting: { perCaller: 10, total: 10 } };
  it.each([
    ["nobody has more than half of it", {}, ["ada", "eve"]],
    ["the app has said how many of each may wait", upToTen, ["ada"]],
    ["those who fill it name nobody", {}, [skip]],
  ])("says nothing about that when %s", async (_, more, callers) => {
    const { askTimes, notices } = await fullModel(more);
    for (let i = 0; i < 10; i++) askTimes(1, { perUser: callers[i % callers.length] });
    await pass(SECOND);
    askTimes(3, { perUser: "bob" });
    await pass(0);
    expect(notices).toEqual([]);
  });
});
