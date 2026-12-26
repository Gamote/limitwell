import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import {
  concurrency,
  defineLimits,
  type EndedWork,
  failures,
  type LimitActivity,
  memory,
  type Notice,
  type Observer,
  rate,
  StoreDown,
  skip,
} from "../src/index.ts";
import type { MemoryStore } from "../src/stores/memory/memory.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { type Followed, follow, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();

interface LateCheck {
  /** How long the limits may take to close. */
  readonly seconds: number;
  readonly arrivesAfterMs: number;
  readonly whenStoreDown?: StoreDown;
}

function openWork(longestWork = { minutes: 5 }) {
  const store = new BreakableStore();
  const notices: Notice[] = [];
  const ended: EndedWork[] = [];
  let readActivity: () => readonly LimitActivity[] = () => [];
  const limits = defineLimits(
    {
      open: concurrency(2, { overLimit: { waitUpTo: { seconds: 30 } } }),
      tokens: rate(100, { hours: 1 }, { counts: "tokens" }),
      signIns: failures(3, { hours: 1 }),
    },
    {
      store,
      longestWork,
      log: (notice) => void notices.push(notice),
      observe: [
        {
          ended: (work) => void ended.push(work),
          start: (_, now) => {
            readActivity = now;
          },
        },
      ],
    },
  );
  const start = async () => {
    const held = await limits.hold({ open: "ada" });
    if (!held.ok) throw new Error("There was room");
    return held;
  };
  const left = async () => (await limits.inspect({ open: "ada" })).open?.left;
  const activity = () => readActivity();
  return { limits, store, start, left, notices, ended, activity };
}

describe("work that runs", () => {
  it("keeps its place for as long as its process renews it, however long that is", async () => {
    const { start, left } = openWork();
    const work = await start();
    await pass(4 * MINUTE);
    expect(await left()).toBe(1);
    await work.end();
    expect(await left()).toBe(2);
  });

  it("doesn't get its place back by a renewal that was under way when it ended", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ open: concurrency(1) }, { store, log: () => undefined });
    const work = await limits.hold({ open: "ada" });
    store.arrivesAfterMs = { renew: 50 };
    await pass(10 * SECOND);
    expect(store.calls).toContain("renew");
    if (work.ok) void work.end();
    await pass(100);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
  });

  it("doesn't get its place back when it ends while its process still renews the places of others", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ open: concurrency(1) }, { store, log: () => undefined });
    // More than go into one call.
    const works = [];
    for (let i = 0; i < 101; i++) works.push(await limits.hold({ open: `user ${i}` }));
    store.arrivesAfterMs = { renew: 50 };
    await pass(10 * SECOND);
    const last = works.at(-1);
    if (last?.ok) void last.end();
    await pass(200);
    expect(store.calls.filter((call) => call === "renew").length).toBeGreaterThan(0);
    expect((await limits.inspect({ open: "user 100" })).open?.left).toBe(1);
    expect((await limits.inspect({ open: "user 99" })).open?.left).toBe(0);
  });

  it("doesn't get back a place that it lets go while its process still renews the places of others", async () => {
    const store = new BreakableStore();
    const allowed = { open: concurrency(1000) };
    const createProcess = () =>
      defineLimits(allowed, { store: store.forOtherProcess(), log: () => undefined });
    const limits = createProcess();
    const { signal } = new AbortController();
    const hold = () => adapterOf(limits).hold({ open: "ada" }, { signal, route: "GET /" });
    const works = await Promise.all(Array.from({ length: 101 }, hold));
    // Its place is in the second call, which is sent when the first one is answered.
    const last = works.at(-1);
    store.arrivesAfterMs = { renew: 300 };
    await pass(10 * SECOND + 1);
    if (last?.ok) await last.letGo();
    await pass(SECOND);
    expect((await createProcess().inspect({ open: "ada" })).open?.left).toBe(900);
  });

  it("is looked after by a timer that keeps nothing of the request which came first", async () => {
    const context = new AsyncLocalStorage<string>();
    const { setInterval } = globalThis;
    const startedIn: unknown[] = [];
    const timers = vi.spyOn(globalThis, "setInterval").mockImplementation(((...asked) => {
      startedIn.push(context.getStore());
      return setInterval(...asked);
    }) as typeof setInterval);
    const limits = defineLimits({ open: concurrency(1) });
    await context.run("the first request", () => limits.run({ open: "ada" }, () => 1));
    await pass(0);
    timers.mockRestore();
    expect(startedIn).toEqual([undefined]);
  });

  it("is followed by an upkeep that forgets what is over, also when nobody asks any more", async () => {
    const store = memory() as MemoryStore;
    const forgets = vi.spyOn(store, "forgetOver");
    const limits = defineLimits({ open: concurrency(1) }, { store });
    await limits.run({ open: "ada" }, () => 1);
    await pass(MINUTE);
    expect(forgets).toHaveBeenCalledTimes(6);
    forgets.mockRestore();
  });

  it("is renewed three times within the life that its place has in a store", async () => {
    const store = new BreakableStore();
    const limits = defineLimits({ open: concurrency(1) }, { store, log: () => undefined });
    void (await limits.hold({ open: "ada" })).ok;
    await pass(MINUTE);
    const everyMs = MINUTE / store.calls.filter((call) => call === "renew").length;
    expect(store.checks[0]?.placeLastsMs).toBeGreaterThanOrEqual(3 * everyMs);
  });

  it("is told to stop after `longestWork`, once, and its later end frees nobody else's place", async () => {
    const { start, left, notices } = openWork();
    const [forgotten] = [await start(), await start()];
    await pass(2 * MINUTE);
    expect(forgotten?.signal.aborted).toBe(false);
    await pass(3 * MINUTE + 11 * SECOND);
    expect(forgotten?.signal.aborted).toBe(true);
    expect(notices.map(({ code, limit, count }) => [code, limit, count])).toEqual([
      ["WORK_TOO_LONG", "open", 1],
    ]);
    expect(notices[0]?.message).toContain("5 minutes");
    await start();
    await start();
    await forgotten?.end();
    expect(await left()).toBe(0);
  });

  it("is told to stop after `longestWork` also when only a rate counts it", async () => {
    const { limits, notices } = openWork();
    const held = await limits.hold({ tokens: "ada" }, { cost: { tokens: 5 } });
    await pass(5 * MINUTE + 11 * SECOND);
    expect(held.ok && held.signal.aborted).toBe(true);
    // A WebSocket that is silent on a route with a rate is no reason to worry anybody.
    expect(notices).toEqual([]);
  });

  it("goes on after `longestWork` while its bytes move", async () => {
    const { limits, left, notices } = openWork();
    let moves = true;
    const held = await adapterOf(limits).hold(
      { open: "ada" },
      { signal: new AbortController().signal, route: "PUT /files", moves: () => moves },
    );
    await pass(20 * MINUTE);
    expect(await left()).toBe(1);
    moves = false;
    await pass(6 * MINUTE);
    expect(await left()).toBe(2);
    expect(held.ok && held.signal.aborted).toBe(true);
    expect(notices.map(({ code, route }) => [code, route])).toEqual([
      ["WORK_TOO_LONG", "PUT /files"],
    ]);
  });

  it("counts as silent when nobody can say whether its bytes move, and holds up no other work", async () => {
    const { limits, store, left, notices } = openWork();
    const error = new Error("socket is gone");
    const moves = () => {
      throw error;
    };
    await adapterOf(limits).hold(
      { open: "ada" },
      { signal: new AbortController().signal, route: "PUT /files", moves },
    );
    await pass(5 * MINUTE + 11 * SECOND);
    expect(await left()).toBe(2);
    expect(notices).toMatchObject([
      { code: "CALLBACK_FAILED", route: "PUT /files", error },
      { code: "WORK_TOO_LONG" },
    ]);
    void (await limits.hold({ open: "bob" })).ok;
    store.calls.length = 0;
    await pass(10 * SECOND);
    expect(store.calls).toContain("renew");
  });

  it("counts an attempt that ran too long as failed, and what a rate has counted stays", async () => {
    const { limits } = openWork();
    const who = { signIns: "ada", tokens: "ada" };
    const held = await limits.hold(who, { cost: { tokens: 40 } });
    if (held.ok) held.setCost({ tokens: 10 });
    await pass(6 * MINUTE);
    expect(await limits.inspect(who)).toMatchObject({ signIns: { left: 2 }, tokens: { left: 90 } });
  });

  it("is seen by observers while it runs, when it has ended, and no longer when the limits are closed", async () => {
    const { start, limits, activity, ended } = openWork();
    const works = [await start(), await start()];
    const waits = follow(limits.hold({ open: "ada" }));
    await pass(1500);
    expect(activity()).toEqual([
      { limit: "open", open: 2, waiting: 1 },
      { limit: "tokens", open: 0, waiting: 0 },
      { limit: "signIns", open: 0, waiting: 0 },
    ]);
    for (const work of works) await Promise.all([work.end(), work.end()]);
    await pass(0);
    expect(waits.answer?.ok).toBe(true);
    expect(activity()[0]).toEqual({ limit: "open", open: 1, waiting: 0 });
    expect(ended).toEqual([
      { limiter: "limits", limits: ["open"], heldMs: 1500 },
      { limiter: "limits", limits: ["open"], heldMs: 1500 },
    ]);
    const closed = follow(limits.close({ within: { seconds: 2 } }));
    await pass(1000);
    expect(activity()[0]).toEqual({ limit: "open", open: 1, waiting: 0 });
    await pass(1500);
    expect(closed).toHaveProperty("answer");
    expect(activity()).toEqual([]);
  });

  it("can let its places go early, and keeps what the rates have counted", async () => {
    const { limits, store, ended } = openWork();
    const who = { open: "ada", tokens: "ada" };
    const held = await adapterOf(limits).hold(who, {
      signal: new AbortController().signal,
      route: "GET /",
      cost: { tokens: 40 },
    });
    if (!held.ok) throw new Error("There was room");
    await held.letGo();
    expect(await limits.inspect(who)).toMatchObject({ open: { left: 2 }, tokens: { left: 60 } });
    const closed = follow(limits.close({ within: { minutes: 1 } }).then(() => "closed"));
    await pass(SECOND);
    expect(closed.answer).toBeUndefined();
    held.setCost({ tokens: 10 });
    await held.end();
    await held.end();
    expect(await limits.inspect(who)).toMatchObject({ open: { left: 2 }, tokens: { left: 90 } });
    expect(ended.map((work) => work.limits)).toEqual([["tokens"]]);
    // The places, and then the cost.
    expect(store.calls.filter((call) => call === "finish")).toHaveLength(2);
  });
});

describe("close", () => {
  it("refuses who waits and who comes, lets open work end, and is done when it has", async () => {
    const { start, limits, store } = openWork();
    const [first, second] = [await start(), await start()];
    const waits = follow(limits.hold({ open: "ada" }));
    await pass(0);
    const closed = follow(limits.close({ within: { seconds: 10 } }).then(() => "closed"));
    await pass(0);
    expect(waits.answer).toMatchObject({ ok: false, reason: "CLOSING" });
    const asked = store.calls.length;
    expect(await limits.take({ tokens: "ada" }, { cost: { tokens: 1 } })).toMatchObject({
      ok: false,
      reason: "CLOSING",
      canRetry: true,
    });
    expect(store.calls).toHaveLength(asked);
    await first?.end();
    await pass(SECOND);
    expect(closed.answer).toBeUndefined();
    expect(second?.signal.aborted).toBe(false);
    await second?.end();
    await pass(50);
    expect(closed.answer).toBe("closed");
  });

  it("tells work to stop that takes longer, and gives its place back", async () => {
    const { start, limits, left } = openWork();
    const work = await start();
    const closed = follow(limits.close({ within: { seconds: 2 } }).then(() => "closed"));
    await pass(2 * SECOND + 50);
    expect(closed.answer).toBe("closed");
    expect(work.signal.aborted).toBe(true);
    expect(await left()).toBe(2);
  });

  it("waits for work at which only a rate counts, too", async () => {
    const { limits } = openWork();
    const held = await limits.hold({ tokens: "ada" }, { cost: { tokens: 5 } });
    const closed = follow(limits.close({ within: { seconds: 5 } }).then(() => "closed"));
    await pass(4 * SECOND);
    expect(closed.answer).toBeUndefined();
    await pass(SECOND + 50);
    expect(closed.answer).toBe("closed");
    expect(held.ok && held.signal.aborted).toBe(true);
  });

  it("is never done while work runs, whenever it comes", async () => {
    for (let turns = 0; turns < 40; turns++) {
      const { limits } = openWork();
      const order: string[] = [];
      const asked = limits.run({ open: "ada" }, async () => {
        await new Promise((end) => setTimeout(end, 500));
        order.push("work");
      });
      for (let turn = 0; turn < turns; turn++) await Promise.resolve();
      void limits.close({ within: { seconds: 5 } }).then(() => order.push("close"));
      await pass(600);
      const { ok } = await asked;
      expect(order, `after ${turns} turns`).toEqual(ok ? ["work", "close"] : ["close"]);
    }
  });

  it("waits for work that was let in when an observer closes the limits as soon as it hears of it", async () => {
    let closed: Followed<string> | undefined;
    const close = () => limits.close({ within: { seconds: 5 } }).then(() => "closed");
    const observer: Observer = {
      decision: () => {
        closed ??= follow(close());
      },
    };
    const limits = defineLimits({ open: concurrency(1) }, { store: memory(), observe: [observer] });
    const held = await limits.hold({ open: "ada" });
    await pass(SECOND);
    expect(closed).toBeDefined();
    expect(closed?.answer).toBeUndefined();
    if (held.ok) await held.end();
    await pass(50);
    expect(closed?.answer).toBe("closed");
  });

  it("waits until the store has heard of an end, also of one that waits for a renewal itself", async () => {
    const { store, start, limits } = openWork();
    const work = await start();
    store.arrivesAfterMs = { renew: 200, finish: 200 };
    await pass(10 * SECOND + 100);
    void work.end();
    const closed = follow(limits.close({ within: { seconds: 5 } }).then(() => "closed"));
    await pass(250);
    expect(closed.answer).toBeUndefined();
    await pass(100);
    expect(closed.answer).toBe("closed");
  });

  it.each([
    ["pause", { minutes: 1 }],
    ["reset", undefined],
  ] as const)("waits until the store has heard of a `%s`", async (name, time) => {
    const { store, limits } = openWork();
    store.arrivesAfterMs = { [name]: 200 };
    const order: string[] = [];
    const call = limits[name] as (who: object, time?: object) => Promise<unknown>;
    void call({ tokens: "ada" }, time).then(() => order.push(name));
    void limits.close({ within: { seconds: 5 } }).then(() => order.push("close"));
    await pass(SECOND);
    expect(order).toEqual([name, "close"]);
  });

  it("waits no longer than the shortest time it was given, which can be none", async () => {
    const { start, limits } = openWork();
    const work = await start();
    const closed = follow(limits.close({ within: { minutes: 10 } }).then(() => "closed"));
    await pass(SECOND);
    void limits.close({ within: { seconds: 0 } });
    void limits.close({ within: { minutes: 20 } });
    await pass(50);
    expect(closed.answer).toBe("closed");
    expect(work.signal.aborted).toBe(true);
  });

  it("rejects for a time that can't be used, and goes on", async () => {
    const { limits } = openWork();
    const close = limits.close as (options?: object) => Promise<void>;
    for (const [options, message] of [
      [{ within: { seconds: -1 } }, "Write a number of 0"],
      [{}, "`within` is undefined"],
      [undefined, "`within` is undefined"],
    ] as const)
      await expect(close(options)).rejects.toMatchObject({
        name: "LimitError",
        message: expect.stringContaining(message),
      });
    expect((await limits.take({ tokens: "ada" }, { cost: { tokens: 1 } })).ok).toBe(true);
  });

  it("waits for questions that are under way, so that no work begins afterwards", async () => {
    const { store, limits } = openWork();
    store.answersAfterMs = 100;
    let hasBegun = false;
    const asked = follow(
      limits.run({ open: "ada" }, () => {
        hasBegun = true;
      }),
    );
    await pass(10);
    const closed = follow(limits.close({ within: { seconds: 2 } }).then(() => "closed"));
    await pass(50);
    expect(closed.answer).toBeUndefined();
    await pass(300);
    expect(closed.answer).toBe("closed");
    expect(asked.answer).toMatchObject({ ok: false, reason: "CLOSING" });
    expect(hasBegun).toBe(false);
  });

  /** The work ends while the store can't be reached. */
  async function closeWithEndLeft(seconds: number, network: Network) {
    const { start, limits, store } = openWork();
    const otherProcess = defineLimits(
      { open: concurrency(2) },
      { store: store.forOtherProcess(), log: () => undefined },
    );
    const left = async () => (await otherProcess.inspect({ open: "ada" })).open?.left;
    const work = await start();
    store.network = network;
    void work.end();
    await pass(SECOND);
    const closed = follow(limits.close({ within: { seconds } }).then(() => "closed"));
    return { store, closed, limits, left };
  }

  it("tells the store first what it couldn't be told before, so that no place stays taken", async () => {
    const { store, closed, left } = await closeWithEndLeft(10, Network.NO_CONNECTION);
    await pass(500);
    expect(closed.answer).toBeUndefined();
    store.network = Network.UP;
    await pass(100);
    expect(closed.answer).toBe("closed");
    expect(await left()).toBe(2);
  });

  it("stops trying that when it is called again with a shorter time", async () => {
    const { closed, limits } = await closeWithEndLeft(10, Network.HANGS);
    await pass(500);
    expect(closed.answer).toBeUndefined();
    void limits.close({ within: { seconds: 0 } });
    await pass(50);
    expect(closed.answer).toBe("closed");
    await pass(SECOND);
    // Nothing keeps the process alive.
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["for two seconds at most", 10, Network.NO_CONNECTION, 2000],
    ["for two seconds at most when the store doesn't answer", 10, Network.HANGS, 2000],
    ["for as long as it may", 1, Network.HANGS, 1000],
    ["not at all when it mustn't wait", 0, Network.NO_CONNECTION, 0],
  ])("tries that %s", async (_, seconds, network, afterMs) => {
    const { closed } = await closeWithEndLeft(seconds, network);
    await pass(5 * SECOND);
    expect(closed.answer).toBe("closed");
    expect(closed.afterMs).toBeCloseTo(afterMs, -2);
  });

  /** A request over a store that is too slow for it, so this process decides alone, and the limits close right after. */
  async function closeWithCheckLate(
    { seconds, arrivesAfterMs, whenStoreDown = StoreDown.COUNT_IN_PROCESS }: LateCheck,
    whileLate: (store: BreakableStore) => void = () => undefined,
  ) {
    const store = new BreakableStore();
    const perUser = rate(100, { hours: 1 }, { counts: "tokens", whenStoreDown });
    const limits = defineLimits({ perUser }, { store, log: () => undefined });
    const otherProcess = defineLimits({ perUser }, { store: store.forOtherProcess() });
    store.arrivesAfterMs = { check: arrivesAfterMs, finish: 200 };
    const asked = follow(limits.hold({ perUser: "ada" }, { cost: { tokens: 50 } }));
    await pass(store.deadlineMs + 50);
    const { answer } = asked;
    if (answer?.ok) {
      answer.setCost({ tokens: 10 });
      await answer.end();
    }
    whileLate(store);
    const closed = follow(limits.close({ within: { seconds } }).then(() => "closed"));
    await pass(5 * SECOND);
    expect(closed.answer).toBe("closed");
    const left = (await otherProcess.inspect({ perUser: "ada" })).perUser?.left;
    return { isIn: answer?.ok, closedAfterMs: closed.afterMs, left };
  }

  it.each([
    ["the real cost of what was let in", StoreDown.COUNT_IN_PROCESS, true, 90],
    ["that it was refused", StoreDown.REFUSE, false, 100],
  ])("tells a store that answers late %s", async (_, whenStoreDown, isIn, left) => {
    const late = { seconds: 10, arrivesAfterMs: 1500, whenStoreDown };
    const closed = await closeWithCheckLate(late);
    expect(closed).toMatchObject({ isIn, left });
    // The answer comes after 950 ms, and the store hears of the correction 200 ms later.
    expect(closed.closedAfterMs).toBeGreaterThanOrEqual(1150);
    expect(closed.closedAfterMs).toBeLessThan(1300);
  });

  it("gives back what a caller was charged who left before the store had answered", async () => {
    const store = new BreakableStore();
    const perUser = rate(100, { hours: 1 });
    const limits = defineLimits({ perUser }, { store, log: () => undefined });
    const otherProcess = defineLimits({ perUser }, { store: store.forOtherProcess() });
    store.answersAfterMs = 200;
    const caller = new AbortController();
    const asked = follow(limits.take({ perUser: "ada" }, { signal: caller.signal }));
    await pass(50);
    caller.abort();
    const closed = follow(limits.close({ within: { seconds: 10 } }).then(() => "closed"));
    await pass(SECOND);
    expect(asked.answer).toMatchObject({ ok: false, reason: "CALLER_LEFT" });
    expect(closed.afterMs).toBeGreaterThan(200);
    expect(store.calls).toEqual(["check", "finish"]);
    store.answersAfterMs = 0;
    expect((await otherProcess.inspect({ perUser: "ada" })).perUser?.left).toBe(100);
  });

  it("tries to tell it that again when the connection is lost at that moment", async () => {
    const late = { seconds: 10, arrivesAfterMs: 700 };
    const { left } = await closeWithCheckLate(late, (store) => {
      store.network = Network.NO_CONNECTION;
      setTimeout(() => {
        store.network = Network.UP;
      }, 500);
    });
    expect(left).toBe(90);
  });

  it.each([
    ["for two seconds at most", 10, 2000],
    ["for as long as it may", 1, 1000],
    ["not at all when it mustn't wait", 0, 0],
  ])("waits for such an answer %s", async (_, seconds, afterMs) => {
    const late = { seconds, arrivesAfterMs: 20 * SECOND };
    expect((await closeWithCheckLate(late)).closedAfterMs).toBeCloseTo(afterMs, -2);
  });

  it("waits no longer once the store has failed after its deadline", async () => {
    const store = new BreakableStore();
    store.check = () =>
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("READONLY")), 700);
      });
    const limits = defineLimits(
      { calls: rate(1, { minutes: 1 }) },
      { store, log: () => undefined },
    );
    void limits.take({ calls: "ada" });
    await pass(store.deadlineMs + 50);
    const closed = follow(limits.close({ within: { seconds: 10 } }).then(() => "closed"));
    await pass(5 * SECOND);
    expect(closed.answer).toBe("closed");
    expect(closed.afterMs).toBeCloseTo(700 - 550, -2);
  });

  it("tells work to stop at which no limit counts, also when both come in one turn", async () => {
    const { limits } = openWork();
    const asked = limits.hold({ open: skip });
    const closed = limits.close({ within: { seconds: 0 } });
    await pass(100);
    await closed;
    const held = await asked;
    expect(held.ok && held.signal.reason).toMatchObject({
      message: "The process is shutting down",
    });
  });

  it("frees the name for another limiter with the same store", async () => {
    const store = memory();
    const define = () => defineLimits({ open: concurrency(1) }, { store });
    const limits = define();
    expect(define).toThrow("would use the same counts");
    await limits.close({ within: { seconds: 1 } });
    expect(define).not.toThrow();
  });

  it("can be called twice, and leaves no timer behind", async () => {
    const { limits, start } = openWork();
    await (await start()).end();
    await Promise.all([
      limits.close({ within: { seconds: 1 } }),
      limits.close({ within: { seconds: 1 } }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind when it comes in the same moment as the first call", async () => {
    const define = () => defineLimits({ calls: rate(1, { minutes: 1 }) }, { log: () => undefined });
    for (const call of [
      (limits: ReturnType<typeof define>) => limits.take({ calls: "ada" }).then(({ ok }) => ok),
      (limits: ReturnType<typeof define>) => limits.pause({ calls: "ada" }, { seconds: 1 }),
    ]) {
      const limits = define();
      const first = call(limits);
      const closed = limits.close({ within: { seconds: 0 } });
      await pass(100);
      await Promise.all([first, closed]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
