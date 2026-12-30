import { getEventListeners, once } from "node:events";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import {
  Burst,
  concurrency,
  defineLimits,
  Every,
  failures,
  type Limits,
  type LimitsOptions,
  memory,
  type Notice,
  OverLimit,
  quota,
  type RateLimit,
  rate,
  skip,
} from "../src/index.ts";
import { defineStore } from "../src/store.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, HOUR, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import type { Asked } from "./processes.ts";
import { Table } from "./table.ts";

moveTimeByHand();

it("takes an option that is undefined for one that isn't there", async () => {
  const limits = defineLimits(
    { perUser: rate(1, { minutes: 1 }), open: concurrency(1) },
    {
      name: undefined,
      store: memory({ maxCallers: undefined }),
      log: undefined,
      observe: undefined,
      override: undefined,
      longestWork: undefined,
    },
  );
  const none = { cost: undefined, signal: undefined };
  expect((await limits.take({ perUser: "ada" }, none)).ok).toBe(true);
  expect((await limits.take({ perUser: "ada" }, none)).ok).toBe(false);
  const done = await limits.run({ open: "ada" }, () => 5, { ...none, failed: undefined });
  expect(done).toMatchObject({ ok: true, value: 5 });
  expect((await limits.hold({ open: "ada" }, none)).ok).toBe(true);
  const closed = limits.close({ within: { seconds: 1 } });
  await pass(SECOND);
  await closed;
});

function quietly() {
  const notices: Notice[] = [];
  return { notices, log: (notice: Notice) => void notices.push(notice) };
}

it("throws for an option that it doesn't know and for work that is no function, and counts nothing", async () => {
  const limits = defineLimits({
    perUser: rate(1, { minutes: 1 }),
    signIns: failures(1, { minutes: 1 }),
  });
  const who = { perUser: "ada" };
  const wrong = { costs: 5 } as object;
  await expect(limits.take(who, wrong)).rejects.toThrow(
    'take() has no option "costs". It has cost, signal',
  );
  await expect(limits.hold(who, wrong)).rejects.toThrow('hold() has no option "costs"');
  const attempt = limits.run({ signIns: "ada" }, () => true, { fialed: () => false } as never);
  await expect(attempt).rejects.toThrow(
    'run() has no option "fialed". It has cost, signal, failed',
  );
  await expect(limits.run(who, 5 as never)).rejects.toThrow("`work` is 5. Write a function");
  expect(await limits.inspect({ ...who, signIns: "ada" })).toMatchObject({
    perUser: { left: 1 },
    signIns: { left: 1 },
  });
});

it.each([
  { store: "memory", create: () => memory() },
  { store: "a shared store", create: () => new BreakableStore() },
])("throws for a signal that is none, and counts nothing: $store", async ({ create }) => {
  const limits = defineLimits({ perUser: rate(5, { minutes: 1 }) }, { store: create() });
  const who = { perUser: "ada" };
  const says = "`signal` is an object, and no signal. Pass one, such as { signal: request.signal }";
  // The one that is easily written: what makes a signal, and not the signal.
  const wrong = { signal: new AbortController() } as object;
  await expect(limits.take(who, wrong)).rejects.toThrow(says);
  await expect(limits.hold(who, wrong)).rejects.toThrow(says);
  await expect(limits.run(who, () => 1, wrong)).rejects.toThrow(says);
  expect(await limits.inspect(who)).toMatchObject({ perUser: { left: 5 } });
});

describe("what a request has got onto Object.prototype, through a library that merges what it sent", () => {
  const openProcess = (options: LimitsOptions) =>
    defineLimits(
      {
        perUser: rate(2, { minutes: 1 }),
        plans: rate({ free: 2, paid: 9 }, { minutes: 1 }),
        tokens: rate(10, { minutes: 1 }, { counts: "tokens" }),
        blocks: rate(2, { minutes: 1 }, { block: { for: { minutes: 5 } } }),
        perMonth: quota(2, Every.MONTH),
        open: concurrency(1),
        signIns: failures(2, { minutes: 1 }, { overLimit: OverLimit.REFUSE }),
      },
      { ...options, log: () => {} },
    );
  type Process = ReturnType<typeof openProcess>;
  const noPlan = { id: "ada" } as { id: string; plan: "free" };
  const noCost = {} as { cost: { tokens: number } };
  const nothing = undefined as unknown as typeof noCost;
  const failed = (right: unknown) => !right;
  /** With how many of 12 get in. */
  const asks: [name: string, letIn: number, ask: (limits: Process) => ReturnType<Asked>][] = [
    ["perUser", 2, (limits) => limits.take({ perUser: "ada" })],
    ["no plan", 2, (limits) => limits.take({ plans: noPlan })],
    ["no cost", 10, (limits) => limits.take({ tokens: "ada" }, noCost)],
    ["no options", 10, (limits) => limits.take({ tokens: "eve" }, nothing)],
    ["blocks", 2, (limits) => limits.take({ blocks: "ada" })],
    ["perMonth", 2, (limits) => limits.take({ perMonth: "ada" })],
    ["open", 1, (limits) => limits.hold({ open: "ada" })],
    ["work that ends", 12, (limits) => limits.run({ open: "eve" }, () => 5)],
    ["signIns", 2, (limits) => limits.run({ signIns: "ada" }, () => false, { failed })],
  ];

  /** Processes that share a store take turns. */
  async function countLetIn(processes: readonly Process[]) {
    const letIn: [name: string, letIn: number][] = [];
    for (const [name, , ask] of asks) {
      let count = 0;
      for (let i = 0; i < 12 / processes.length; i++)
        for (const limits of processes) if ((await ask(limits)).ok) count++;
      letIn.push([name, count]);
    }
    return letIn;
  }

  it.each<[name: string, value: unknown]>([
    ["block", 0],
    ["cost", { tokens: 5 }],
    ["failed", 5],
    ["forgetOver", 0],
    ["foundBy", []],
    ["name", "ada"],
    ["period", 0],
    ["places", 0],
    ["plan", "paid"],
    ["s", 3_600_000],
    ["signal", 5],
    ["times", "paid"],
  ])(
    "changes nothing in memory, in a database, and while the store is away: %s",
    async (name, value) => {
      const table = new Table();
      const openOnTable = () =>
        openProcess({ store: defineStore({ name: "Table", change: table.connect() }) });
      const away = new BreakableStore();
      away.network = Network.NO_CONNECTION;
      const ways = [
        [openProcess({})],
        [openOnTable(), openOnTable()],
        [openProcess({ store: away })],
      ];
      Object.defineProperty(Object.prototype, name, {
        value,
        enumerable: true,
        configurable: true,
      });
      const letIn = await Promise.all(ways.map(countLetIn)).finally(() =>
        Reflect.deleteProperty(Object.prototype, name),
      );
      const expected = asks.map(([ask, count]) => [ask, count]);
      expect(letIn).toEqual([expected, expected, expected]);
    },
  );
});

it("takes a signal that is null for none", async () => {
  const limits = defineLimits({ open: concurrency(1) });
  const none = { signal: null } as object;
  expect(await limits.run({ open: "ada" }, () => 1, none)).toMatchObject({ ok: true, value: 1 });
  expect(await limits.hold({ open: "ada" }, none)).toMatchObject({ ok: true });
});

describe("take", () => {
  it("counts at every limit or at none", async () => {
    const limits = defineLimits({
      perUser: rate(2, { minutes: 1 }),
      all: rate(10, { minutes: 1 }),
    });
    const who = { perUser: "ada", all: "all" };
    expect((await limits.take(who)).ok).toBe(true);
    expect((await limits.take(who)).limits.all?.left).toBe(8);
    expect(await limits.take(who)).toMatchObject({
      ok: false,
      reason: "OVER_LIMIT",
      limit: "perUser",
    });
    expect(await limits.inspect(who)).toMatchObject({ perUser: { left: 0 }, all: { left: 8 } });
  });

  it("names the limit that is full for longest, whichever was asked first", async () => {
    const limits = defineLimits({ short: rate(1, { minutes: 1 }), long: rate(1, { hours: 1 }) });
    void (await limits.take({ short: "ada", long: "ada" })).ok;
    for (const who of [
      { short: "ada", long: "ada" },
      { long: "ada", short: "ada" },
    ]) {
      const { retryAfterMs, ...answer } = (await limits.take(who)) as { retryAfterMs: number };
      expect(answer).toMatchObject({ ok: false, limit: "long" });
      expect(retryAfterMs).toBeGreaterThan(HOUR - 1);
    }
  });

  it.each([
    ["counted exactly", {}],
    ["at a pace", { burst: Burst.WHOLE_LIMIT }],
    ["at a pace with a burst of 3", { burst: 3 }],
  ])("lets in whoever waits exactly as long as told, %s", async (_, options) => {
    const limits = defineLimits({ perUser: rate(7, { seconds: 3 }, options) });
    let told = 0;
    for (let i = 0; i < 200; i++) {
      const answer = await limits.take({ perUser: "ada" });
      if (answer.ok) continue;
      told++;
      await pass(answer.retryAfterMs ?? 0);
      expect(await limits.take({ perUser: "ada" })).toMatchObject({ ok: true });
    }
    expect(told).toBeGreaterThan(10);
  });

  it("lets in whoever comes a millisecond early, since a timer can be that early", async () => {
    const early = async (options: object, isShared: boolean, isPaused: boolean) => {
      const store = isShared ? { store: new BreakableStore() } : {};
      const limits = defineLimits(
        { perUser: rate(7, { seconds: 3 }, options) },
        { ...store, log: () => undefined },
      );
      const passed: boolean[] = [];
      for (let i = 0; i < 30; i++) {
        if (isPaused) await limits.pause({ perUser: "ada" }, { milliseconds: 100 + i });
        let told = 0;
        // The second one is told from what the process remembers.
        for (let refused = 0; refused < 2; ) {
          const answer = await limits.take({ perUser: "ada" });
          if (answer.ok) continue;
          told = answer.retryAfterMs ?? 0;
          if (++refused === 1) await pass(5);
        }
        await pass(told - 1);
        passed.push((await limits.take({ perUser: "ada" })).ok);
      }
      return passed.filter((ok) => !ok).length;
    };
    const refused: Record<string, number> = {};
    for (const [how, options] of Object.entries({
      exact: {},
      pace: { burst: Burst.WHOLE_LIMIT },
      burst: { burst: 3 },
    }))
      for (const isShared of [false, true])
        for (const isPaused of [false, true])
          refused[`${how}, shared ${isShared}, paused ${isPaused}`] = await early(
            options,
            isShared,
            isPaused,
          );
    expect(
      Object.values(refused).every((count) => count === 0),
      JSON.stringify(refused),
    ).toBe(true);
  });

  it.each([
    [1, 2, 3],
    [60, 61, 73],
    [3600, 3601, 3661],
  ])(
    "tells strangers to come back a second after a period of %i, since a timer can be early, a little spread",
    async (seconds, least, most) => {
      const limits = defineLimits({ perUser: rate(1, { seconds }) });
      void (await limits.take({ perUser: "ada" })).ok;
      const random = vi.spyOn(Math, "random");
      for (const [value, expected] of [
        [0, least],
        [0.9999, most],
      ] as const) {
        random.mockReturnValue(value);
        const { retryAfterSeconds } = (await limits.take({ perUser: "ada" })) as {
          retryAfterSeconds: number;
        };
        expect(retryAfterSeconds).toBe(expected);
      }
      random.mockRestore();
    },
  );

  it("tells a time that no timer cuts short, also when the store answers a fraction", async () => {
    const store = new BreakableStore();
    const check = store.check.bind(store);
    const { take } = defineLimits(
      { perUser: rate(1, { minutes: 1 }) },
      { store, log: () => undefined },
    );
    void (await take({ perUser: "ada" })).ok;
    store.check = async (...asked) => {
      const { admitted, limits } = await check(...asked);
      return { admitted, limits: limits.map((limit) => ({ ...limit, waitMs: 10.2 })) };
    };
    expect(await take({ perUser: "ada" })).toMatchObject({ ok: false, retryAfterMs: 12 });
  });

  it("says that a request never fits when it costs more than the limit holds, but not at a limit of 0", async () => {
    const { notices, log } = quietly();
    const limits = defineLimits(
      {
        tokens: rate(100, { minutes: 1 }, { counts: "tokens" }),
        money: quota(100, Every.DAY, { counts: "cents" }),
        closed: rate(0, { minutes: 1 }),
      },
      { log },
    );
    void (await limits.take({ money: "ada" }, { cost: { cents: 101 } })).ok;
    expect(await limits.take({ tokens: "ada" }, { cost: { tokens: 101 } })).toMatchObject({
      ok: false,
      reason: "NEVER_FITS",
      canRetry: false,
    });
    expect(await limits.take({ closed: "ada" })).toMatchObject({ ok: false, reason: "NEVER_FITS" });
    expect(notices.map(({ code, limit }) => [code, limit])).toEqual([
      ["NEVER_FITS", "money"],
      ["NEVER_FITS", "tokens"],
    ]);
    // A quota has no burst.
    expect(notices.map(({ message }) => message.split(". ")[1])).toEqual([
      "Raise the limit, or lower the cost",
      "Raise the limit or its burst, or lower the cost",
    ]);
  });

  it.each([
    [
      { perUsr: "ada" },
      undefined,
      'There is no limit called "perUsr". The limits are perUser, open',
    ],
    [{ open: "ada" }, undefined, "so it can't be taken. Use run(), or hold()"],
    [{ perUser: "ada" }, { cost: { tokens: 1 } }, 'No limit counts "tokens". No limit counts any'],
    [{ perUser: "ada" }, { cost: 2 }, "None of these limits counts a unit, so leave `cost` out"],
  ])("rejects what the types refuse, for plain JavaScript: %j", async (who, options, message) => {
    const limits = defineLimits({ perUser: rate(2, { minutes: 1 }), open: concurrency(1) });
    const take = limits.take as (who: object, options?: object) => Promise<unknown>;
    const isWrong = { name: "LimitError", message: expect.stringContaining(message) };
    await expect(take(who, options)).rejects.toMatchObject(isWrong);
  });
});

it.each([
  ["a text", "ada", '"ada"'],
  ["nothing", undefined, "undefined"],
  ["a list", ["ada"], "a list"],
  ["a promise that nobody awaited", Promise.resolve({ perUser: "ada" }), "a promise"],
])("lets nobody through when it is asked with %s, and says how to ask", async (_, who, shown) => {
  const limits = defineLimits({ perUser: rate(2, { minutes: 1 }) });
  const { take, run, hold, inspect } = limits as unknown as Record<
    string,
    (who: unknown, work?: () => void) => Promise<unknown>
  >;
  for (const asked of [take?.(who), run?.(who, () => undefined), hold?.(who), inspect?.(who)])
    await expect(asked).rejects.toMatchObject({
      name: "LimitError",
      message: expect.stringContaining(`such as { perUser: id }, and not with ${shown}`),
    });
});

describe("a cost that names no unit", () => {
  const stores = [
    { where: "in memory", options: () => ({}) },
    { where: "in a store", options: () => ({ store: new BreakableStore() }) },
  ];

  it.each(
    stores.flatMap((store) => [
      { ...store, shown: "2", cost: 2 },
      { ...store, shown: "0", cost: 0 },
      { ...store, shown: '"2"', cost: "2" },
      { ...store, shown: "null", cost: null },
      { ...store, shown: "true", cost: true },
      { ...store, shown: "a list", cost: [2] },
      { ...store, shown: "a function", cost: () => ({ tokens: 2 }) },
      { ...store, shown: "a promise", cost: Promise.resolve({ tokens: 2 }) },
    ]),
  )("is a mistake and counts nothing: $shown $where", async ({ options, cost, shown }) => {
    const limits = defineLimits(
      {
        money: rate(9, { minutes: 1 }, { counts: "cents" }),
        tokens: rate(9, { minutes: 1 }, { counts: "tokens" }),
        perUser: rate(9, { minutes: 1 }),
      },
      options(),
    );
    const { take, run, hold } = limits as unknown as Record<
      string,
      (who: object, ...rest: unknown[]) => Promise<unknown>
    >;
    const work = vi.fn();
    // The unit of a limit that is named here, and not of the first one that has any.
    const asked = [
      take?.({ tokens: "ada" }, { cost }),
      run?.({ perUser: "ada", tokens: "ada" }, work, { cost }),
      hold?.({ tokens: "ada" }, { cost }),
    ];
    for (const one of asked)
      await expect(one).rejects.toMatchObject({
        name: "LimitError",
        message: `Write the cost with its unit, such as { cost: { tokens: 2 } }, and not as ${shown}`,
      });
    await expect(take?.({ perUser: "ada" }, { cost })).rejects.toMatchObject({
      name: "LimitError",
      message: "None of these limits counts a unit, so leave `cost` out",
    });
    expect(work).not.toHaveBeenCalled();
    const { tokens, perUser } = await limits.inspect({ tokens: "ada", perUser: "ada" });
    expect([tokens?.left, perUser?.left]).toEqual([9, 9]);
  });
});

describe("a question that names no limit", () => {
  const stores = [
    { where: "in memory", options: () => ({}) },
    { where: "in a store", options: () => ({ store: new BreakableStore() }) },
  ];

  it.each(stores)("is a mistake and lets nobody through: $where", async ({ options }) => {
    const limits = defineLimits(
      {
        open: concurrency(5),
        perDay: quota(100, Every.DAY),
        perUser: rate(2, { minutes: 1 }),
      },
      options(),
    );
    const { take, run, hold, pause, reset } = limits as unknown as Record<
      string,
      (who: object, ...rest: unknown[]) => Promise<unknown>
    >;
    const work = vi.fn();
    // Each names a limit that it can be asked with.
    const asked = [
      { first: "perDay", answer: take?.({}) },
      { first: "perDay", answer: take?.({}, { signal: new AbortController().signal }) },
      { first: "open", answer: run?.({}, work) },
      { first: "open", answer: run?.({}, work, { failed: () => false }) },
      { first: "open", answer: hold?.({}) },
      { first: "perUser", answer: pause?.({}, { seconds: 1 }) },
      { first: "perDay", answer: reset?.({}) },
    ];
    for (const { first, answer } of asked)
      await expect(answer).rejects.toMatchObject({
        name: "LimitError",
        message: `Name at least one limit, such as { ${first}: id }. For a visitor who isn't signed in, name a limit by address. When no limit is for this caller, write { ${first}: skip }`,
      });
    expect(work).not.toHaveBeenCalled();
  });

  it("says what to call when none of the limits can be asked like that", async () => {
    const work = defineLimits({ open: concurrency(5) }) as unknown as {
      take(who: object): Promise<unknown>;
    };
    await expect(work.take({})).rejects.toThrow(
      `No limit here can be named. "open" counts until the work has ended, so it can't be taken. Use run(), or hold()`,
    );
    const blocks = { perUser: rate(5, { minutes: 1 }, { block: { for: { minutes: 5 } } }) };
    const { pause } = defineLimits({ ...blocks, perDay: quota(5, Every.DAY) }) as unknown as {
      pause(who: object, time: object): Promise<unknown>;
    };
    await expect(pause({}, { minutes: 1 })).rejects.toThrow(
      `No limit here can be named. "perUser" has a block, so it can't be paused`,
    );
  });

  it.each(stores)(
    "is none when each limit is skipped, or when it only looks: $where",
    async ({ options }) => {
      const limits = defineLimits({ perUser: rate(2, { minutes: 1 }) }, options());
      expect(await limits.take({ perUser: skip })).toMatchObject({ ok: true, limits: {} });
      expect(await limits.inspect({})).toEqual({});
      expect(await limits.reset({ perUser: skip })).toBe(false);
    },
  );

  type Ask = (limits: Limits<{ perUser: RateLimit<unknown, never, never> }>) => Promise<unknown>;
  const perUser = skip;
  it.each<[string, Ask]>([
    ["take", (limits) => limits.take({ perUser })],
    ["run", (limits) => limits.run({ perUser }, () => undefined)],
    ["hold", (limits) => limits.hold({ perUser })],
    ["inspect", (limits) => limits.inspect({ perUser })],
    ["pause", (limits) => limits.pause({ perUser }, { minutes: 1 })],
    ["reset", (limits) => limits.reset({ perUser })],
  ])("never reaches the store with `%s` when each limit is skipped", async (_, ask) => {
    const store = new BreakableStore();
    await ask(defineLimits({ perUser: rate(2, { minutes: 1 }) }, { store }));
    expect(store.calls).toEqual([]);
  });
});

it.each([
  { where: "in memory", store: undefined },
  { where: "in a store", store: new BreakableStore() },
])("names all limits of a refusal in the order of the question: $where", async ({ store }) => {
  const limits = defineLimits(
    {
      perMinute: rate(5, { minutes: 1 }),
      full: rate(1, { hours: 1 }),
      perDay: quota(5, Every.DAY),
    },
    store && { store },
  );
  await limits.take({ full: "ada" });
  const refused = await limits.take({ perDay: "ada", perMinute: "ada", full: "ada" });
  expect(refused).toMatchObject({ ok: false, limit: "full" });
  expect(Object.keys(refused.limits)).toEqual(["perDay", "perMinute", "full"]);
});

it("still names the limit that is full for longest when the process remembers it", async () => {
  const limits = defineLimits(
    {
      perMinute: rate(1, { minutes: 1 }),
      perHour: rate(1, { hours: 1 }),
      tokens: rate(5, { days: 1 }, { counts: "tokens" }),
    },
    { store: new BreakableStore(), log: () => undefined },
  );
  const cost = { tokens: 5 };
  const fill = async (who: { perMinute: string } | { perHour: string } | { tokens: string }) => {
    for (let i = 0; i < 2; i++) void (await limits.take(who as { tokens: string }, { cost })).ok;
  };
  await fill({ perMinute: "ada" });
  await fill({ perHour: "ada" });
  const both = { perMinute: "ada", perHour: "ada" };
  expect(await limits.take(both)).toMatchObject({ ok: false, limit: "perHour" });
  // What a unit costs differs from request to request, so the store is asked, and nobody hears of a shorter time.
  await fill({ tokens: "bob" });
  await fill({ perMinute: "bob" });
  const who = { perMinute: "eve", tokens: "bob" };
  void (await limits.take({ perMinute: "eve" })).ok;
  for (let i = 0; i < 2; i++)
    expect(await limits.take(who, { cost })).toMatchObject({ ok: false, limit: "tokens" });
});

describe("run", () => {
  it("answers what the work gave back, and holds a place only while it runs", async () => {
    const limits = defineLimits({ open: concurrency(1) });
    let finish: (value: string) => void = () => undefined;
    const first = limits.run(
      { open: "ada" },
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    await pass(0);
    const second = vi.fn(() => "second");
    expect(await limits.run({ open: "ada" }, second)).toMatchObject({ ok: false, limit: "open" });
    expect(second).not.toHaveBeenCalled();
    finish("first");
    expect(await first).toMatchObject({ ok: true, value: "first" });
    expect(await limits.run({ open: "ada" }, second)).toMatchObject({ ok: true, value: "second" });
  });

  it("gives everything back when the work throws, and hands its error on", async () => {
    const limits = defineLimits({ open: concurrency(1) });
    const error = new Error("from the work");
    const throwsAtOnce = () => {
      throw error;
    };
    await expect(limits.run({ open: "ada" }, throwsAtOnce)).rejects.toBe(error);
    await expect(limits.run({ open: "ada" }, async () => throwsAtOnce())).rejects.toBe(error);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
  });

  describe.each([
    { store: "memory", open: () => memory() },
    { store: "a shared store", open: () => new BreakableStore() },
  ])("that is given a query of a database, over $store", ({ open }) => {
    /** Such a query is no promise. It is sent each time that somebody waits for it. */
    function openQuery(send: () => number) {
      const sent = vi.fn(send);
      const query = {
        // biome-ignore lint/suspicious/noThenProperty: that is what such a query has
        then: (done: (value: number) => void, failed: (error: unknown) => void) => {
          try {
            done(sent());
          } catch (error) {
            failed(error);
          }
        },
      };
      return { sent, query };
    }
    const openLimits = () =>
      defineLimits(
        {
          perUser: rate(9, { minutes: 1 }),
          open: concurrency(9),
          tries: failures(9, { minutes: 1 }),
        },
        { store: open() },
      );
    const failed = (rows: unknown) => rows !== 7;
    const signal = new AbortController().signal;

    it.each([
      { limit: "perUser", options: {} },
      { limit: "open", options: {} },
      { limit: "open", options: { signal } },
      { limit: "perUser", options: { failed } },
      { limit: "tries", options: { failed } },
      { limit: "tries", options: { failed, signal } },
    ])("sends it once, at $limit with $options", async ({ limit, options }) => {
      const limits = openLimits();
      const run = limits.run as (who: object, work: () => unknown, options: object) => unknown;
      for (const isAsync of [false, true]) {
        const { sent, query } = openQuery(() => 7);
        const work = isAsync ? async () => query : () => query;
        expect(await run({ [limit]: "ada" }, work, options)).toMatchObject({ ok: true, value: 7 });
        expect(sent).toHaveBeenCalledOnce();
        const error = new Error("the database is away");
        const broken = openQuery(() => {
          throw error;
        });
        const fails = isAsync ? async () => broken.query : () => broken.query;
        await expect(run({ [limit]: "ada" }, fails, options)).rejects.toBe(error);
        expect(broken.sent).toHaveBeenCalledOnce();
      }
    });
  });

  it("counts failed attempts only, and one that is undecided takes a place until then", async () => {
    const limits = defineLimits({ signIns: failures(3, { minutes: 15 }) });
    const signIn = (isRight: boolean) =>
      limits.run({ signIns: "ada" }, async () => isRight, {
        failed: (right) => !right,
      });
    for (let i = 0; i < 20; i++) expect((await signIn(true)).ok).toBe(true);
    const together = await Promise.all(Array.from({ length: 20 }, () => signIn(false)));
    expect(together.filter(({ ok }) => ok)).toHaveLength(3);
    const refused = await signIn(true);
    expect(refused).toMatchObject({ ok: false, limit: "signIns" });
    await pass(15 * MINUTE + 1);
    expect((await signIn(true)).ok).toBe(true);
  });

  it.each<[what: string, failed: (value?: boolean, error?: unknown) => boolean, left: number]>([
    ["can tell one error from others", (_, error) => error instanceof RangeError, 2],
    ["sees that it threw, also when that was `undefined`", (_, error) => error !== undefined, 1],
    ["counts no error with `right === false`", (right) => right === false, 3],
    ["counts every error with `!right`", (right) => !right, 1],
  ])("asks `failed` also about work that threw, and it %s", async (_, failed, left) => {
    const limits = defineLimits({ signIns: failures(3, { minutes: 15 }) });
    for (const thrown of [new RangeError("from the work"), undefined]) {
      const work = async (): Promise<boolean> => {
        throw thrown;
      };
      await expect(limits.run({ signIns: "ada" }, work, { failed })).rejects.toBe(thrown);
    }
    expect((await limits.inspect({ signIns: "ada" })).signIns?.left).toBe(left);
  });

  it("keeps the place of a stream until its work has stopped, also when its caller has left", async () => {
    const limits = defineLimits({ open: concurrency(1) });
    const left = async () => (await limits.inspect({ open: "ada" })).open?.left;
    let goOn: () => void = () => undefined;
    async function* readRows() {
      yield "a row";
      // A step that hears of no signal.
      await new Promise<void>((resolve) => {
        goOn = resolve;
      });
    }
    const response = new PassThrough();
    const sent = limits.run({ open: "ada" }, () => pipeline(readRows(), response));
    const threw = expect(sent).rejects.toThrow("Premature close");
    await once(response, "data");
    response.destroy();
    await once(response, "close");
    await pass(0);
    expect(await left()).toBe(0);
    goOn();
    await threw;
    expect(await left()).toBe(1);
  });

  it("refuses at once beside an undecided attempt with REFUSE, instead of waiting for it", async () => {
    const options = { overLimit: OverLimit.REFUSE };
    const limits = defineLimits({ signIns: failures(1, { minutes: 15 }, options) });
    void (await limits.hold({ signIns: "ada" })).ok;
    const other = follow<{ ok: boolean }>(limits.hold({ signIns: "ada" }));
    await pass(0);
    expect(other.answer?.ok).toBe(false);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("a typing mistake");
      },
    ],
    ["answers with a promise", async () => false],
    [
      "answers with a promise that rejects",
      async () => {
        throw new Error("a typing mistake");
      },
    ],
    ["answers with nothing", () => undefined],
    [
      "throws something without a text",
      () => {
        throw Object.create(null);
      },
    ],
  ])("counts an attempt as failed when `failed` %s, and reports it", async (_, failed) => {
    const { notices, log } = quietly();
    const limits = defineLimits({ signIns: failures(1, { minutes: 15 }) }, { log });
    const answer = await limits.run({ signIns: "ada" }, async () => "done", {
      failed: failed as unknown as () => boolean,
    });
    expect(answer).toMatchObject({ ok: true, value: "done" });
    expect((await limits.inspect({ signIns: "ada" })).signIns?.left).toBe(0);
    expect(notices.map(({ code }) => code)).toEqual(["CALLBACK_FAILED"]);
  });
});

describe("hold", () => {
  it("ends once, so a second end frees nobody else's place", async () => {
    const limits = defineLimits({ open: concurrency(2) });
    const [first, second] = [
      await limits.hold({ open: "ada" }),
      await limits.hold({ open: "ada" }),
    ];
    if (!first.ok || !second.ok) throw new Error("There was room for both");
    await Promise.all([first.end(), first.end(), first.end()]);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
  });

  it("ends with the block of `await using`, and an attempt that said nothing has failed", async () => {
    const limits = defineLimits({ open: concurrency(1), signIns: failures(5, { minutes: 1 }) });
    const who = { open: "ada", signIns: "ada" };
    {
      const held = await limits.hold(who);
      if (!held.ok) throw new Error("There was room");
      await using _work = held;
    }
    {
      const held = await limits.hold(who);
      if (!held.ok) throw new Error("There was room again");
      await using work = held;
      await work.end({ failed: false });
    }
    expect(await limits.inspect(who)).toMatchObject({ open: { left: 1 }, signIns: { left: 4 } });
  });

  it("can't be used by `await using` when it was refused", async () => {
    const limits = defineLimits({ open: concurrency(0) });
    const held = await limits.hold({ open: "ada" });
    expect(held.ok).toBe(false);
    expect(Symbol.asyncDispose in held).toBe(false);
  });
});

describe("a caller who leaves", () => {
  it("counts nowhere when it had left before, and the store isn't asked", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { perUser: rate(5, { minutes: 1 }), open: concurrency(1) },
      { store },
    );
    const work = vi.fn();
    const who = { perUser: "ada", open: "ada" };
    expect(await limits.run(who, work, { signal: AbortSignal.abort() })).toEqual({
      ok: false,
      reason: "CALLER_LEFT",
      canRetry: true,
      limits: {},
    });
    expect(work).not.toHaveBeenCalled();
    expect(store.calls).toEqual([]);
    expect(await limits.inspect(who)).toMatchObject({ perUser: { left: 5 }, open: { left: 1 } });
  });

  it("gives back what the store counted while it left, and its work never begins", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { perUser: rate(5, { minutes: 1 }), open: concurrency(1) },
      { store },
    );
    const who = { perUser: "ada", open: "ada" };
    const leaves = new AbortController();
    const work = vi.fn();
    store.answersAfterMs = 50;
    const asked = follow(limits.run(who, work, { signal: leaves.signal }));
    await pass(10);
    leaves.abort();
    await pass(0);
    expect(asked.answer).toMatchObject({ ok: false, reason: "CALLER_LEFT" });
    await pass(200);
    store.answersAfterMs = 0;
    expect(work).not.toHaveBeenCalled();
    expect(await limits.inspect(who)).toMatchObject({ perUser: { left: 5 }, open: { left: 1 } });
  });

  it("tells its work by the signal, and the work keeps its place until it ends", async () => {
    const limits = defineLimits({ open: concurrency(1) });
    const leaves = new AbortController();
    const held = await limits.hold({ open: "ada" }, { signal: leaves.signal });
    if (!held.ok) throw new Error("There was room");
    expect(held.signal.aborted).toBe(false);
    leaves.abort();
    expect(held.signal.aborted).toBe(true);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(0);
    await held.end();
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
    const leavesLater = new AbortController();
    const work = ({ signal }: { signal: AbortSignal }) => {
      leavesLater.abort();
      return signal.aborted;
    };
    const ran = await limits.run({ open: "ada" }, work, { signal: leavesLater.signal });
    expect(ran).toMatchObject({ ok: true, value: true });
  });

  it("leaves no listener on a signal that lives long", async () => {
    const limits = defineLimits({ perUser: rate(50, { minutes: 1 }), open: concurrency(10) });
    const { signal } = new AbortController();
    for (let i = 0; i < 60; i++) {
      void (await limits.take({ perUser: "ada" }, { signal })).ok;
      void (await limits.run({ open: "ada" }, () => i, { signal })).ok;
    }
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });
});

it("asks for `failed` where attempts are counted, since every success would count as a failure", async () => {
  const limits = defineLimits({ signIns: failures(2, { minutes: 15 }) });
  let hasRun = false;
  const run = limits.run as (who: object, work: () => void) => Promise<unknown>;
  const asked = run({ signIns: "ada" }, () => {
    hasRun = true;
  });
  // One that also counts a guess whose caller leaves before the answer.
  await expect(asked).rejects.toThrow("Write `failed`, such as { failed: (right) => !right }");
  expect(hasRun).toBe(false);
});
