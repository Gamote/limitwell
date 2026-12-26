import { describe, expect, it } from "vitest";
import {
  type Allowed,
  Burst,
  concurrency,
  defineLimits,
  everyone,
  LimitError,
  memory,
  type Notice,
  type Refused,
  rate,
} from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();

function openLimits(options: object = {}) {
  const store = new BreakableStore();
  const notices: Notice[] = [];
  const createProcess = () =>
    defineLimits(
      { api: rate(10, { seconds: 1 }, options), open: concurrency(1) },
      { store: store.forOtherProcess(), log: (notice) => void notices.push(notice) },
    );
  const limits = createProcess();
  const ask = async (from = limits) => (await from.take({ api: everyone })).ok;
  return { store, limits, createProcess, ask, notices };
}

describe("pause", () => {
  it.each([
    ["counted exactly", {}],
    ["at a pace", { burst: Burst.WHOLE_LIMIT }],
  ])(
    "lets nobody through in any process, and afterwards one after the other, %s",
    async (_, options) => {
      const { limits, createProcess, ask, notices } = openLimits(options);
      const other = createProcess();
      await limits.pause({ api: everyone }, { seconds: 30 });
      expect(await other.take({ api: everyone })).toMatchObject({
        ok: false,
        reason: "OVER_LIMIT",
        retryAfterMs: 30 * SECOND + 1,
      });
      await pass(30 * SECOND - 1);
      expect(await ask()).toBe(false);
      await pass(2);
      expect([await ask(), await ask(other), await ask()]).toEqual([true, false, false]);
      await pass(102);
      expect([await ask(), await ask(other)]).toEqual([true, false]);
      expect(notices.map(({ code, limit }) => [code, limit])).toEqual([["PAUSED", "api"]]);
      expect(notices[0]?.message).toContain("30 seconds");
    },
  );

  it("is never shortened by another one, and lasts a day at most", async () => {
    const { limits } = openLimits();
    await limits.pause({ api: everyone }, { hours: 20 });
    await limits.pause({ api: everyone }, { seconds: 1 });
    await pass(19 * 3600 * SECOND);
    expect((await limits.take({ api: everyone })).ok).toBe(false);
    await limits.pause({ api: everyone }, { days: 3 });
    expect(await limits.take({ api: everyone })).toMatchObject({
      retryAfterMs: 24 * 3600 * SECOND + 1,
    });
  });

  it("holds in this process at once when the store is away, and everywhere when it is back", async () => {
    const { store, limits, createProcess, ask } = openLimits();
    const other = createProcess();
    store.network = Network.NO_CONNECTION;
    await limits.pause({ api: everyone }, { seconds: 60 });
    expect(await ask()).toBe(false);
    store.network = Network.UP;
    expect(await ask(other)).toBe(true);
    await pass(10 * SECOND);
    expect(await ask()).toBe(false);
    await pass(10);
    expect(await ask(other)).toBe(false);
    await pass(51 * SECOND);
    expect(await ask(other)).toBe(true);
  });

  it("is asked of the store a second time when one answer is missing", async () => {
    const { store, limits, createProcess, ask } = openLimits();
    const pause = store.pause.bind(store);
    let asked = 0;
    store.pause = async (sent) => {
      if (asked++ === 0) throw new Error("ECONNRESET");
      return pause(sent);
    };
    await limits.pause({ api: everyone }, { seconds: 30 });
    expect(await ask(createProcess())).toBe(false);
  });

  it.each([
    ["of fifty callers", (i: number) => `caller ${i}`],
    ["of one caller", () => everyone],
  ])("asks the store once for each of fifty at once, %s", async (_, nameCaller) => {
    const { store, limits } = openLimits();
    store.answersAfterMs = 5;
    for (let i = 0; i < 50; i++) void limits.pause({ api: nameCaller(i) }, { seconds: 30 + i });
    await pass(SECOND);
    expect(store.calls).toEqual(Array.from({ length: 50 }, () => "pause"));
  });

  it("is told once the store is back, also when another caller was paused after it", async () => {
    const { store, limits, createProcess } = openLimits();
    const other = createProcess();
    store.network = Network.NO_CONNECTION;
    await limits.pause({ api: "ada" }, { minutes: 5 });
    store.network = Network.UP;
    await limits.pause({ api: "bob" }, { minutes: 5 });
    await pass(10 * SECOND);
    for (const api of ["ada", "bob"]) expect((await other.take({ api })).ok).toBe(false);
  });

  it("is told once although the store fails again and again while it hears what it has missed", async () => {
    const { store, limits, createProcess } = openLimits();
    const other = createProcess();
    store.network = Network.NO_CONNECTION;
    for (let i = 0; i < 50; i++) await limits.pause({ api: `caller ${i}` }, { minutes: 5 });
    store.network = Network.UP;
    store.answersAfterMs = 5;
    const before = store.calls.length;
    const inspect = store.inspect.bind(store);
    store.inspect = async (asked) => {
      const states = await inspect(asked);
      if (store.calls.length % 2 === 0) throw new Error("READONLY");
      return states;
    };
    for (let i = 0; i < 100; i++) {
      limits.inspect({ api: "somebody else" }).catch(() => undefined);
      await pass(20);
    }
    const pauses = store.calls.slice(before).filter((call) => call === "pause");
    expect(pauses).toHaveLength(50);
    store.answersAfterMs = 0;
    expect((await other.take({ api: "caller 49" })).ok).toBe(false);
  });

  it("is told with the others that the store has missed when it failed while they are sent", async () => {
    const { store, limits, createProcess } = openLimits();
    const other = createProcess();
    store.network = Network.NO_CONNECTION;
    for (let i = 0; i < 50; i++) await limits.pause({ api: `caller ${i}` }, { minutes: 5 });
    store.network = Network.UP;
    store.answersAfterMs = 5;
    const pause = store.pause.bind(store);
    let failures = 0;
    store.pause = async (sent) => {
      // Those that the store has missed don't last so long any more.
      if (sent.ms === 5 * MINUTE && failures++ < 2) throw new Error("READONLY");
      return pause(sent);
    };
    await pass(20);
    limits.inspect({ api: "somebody else" }).catch(() => undefined);
    await pass(50);
    await limits.pause({ api: "ada" }, { minutes: 5 });
    expect(failures).toBe(2);
    await pass(SECOND);
    store.answersAfterMs = 0;
    expect((await other.take({ api: "ada" })).ok).toBe(false);
  });

  it("reaches the store within ten seconds after it failed, also when nobody asks anything", async () => {
    const { store, limits, createProcess, ask } = openLimits();
    const other = createProcess();
    store.network = Network.FAILS;
    await limits.pause({ api: everyone }, { seconds: 60 });
    store.network = Network.UP;
    expect(await ask(other)).toBe(true);
    await pass(10 * SECOND);
    expect(await ask(other)).toBe(false);
  });

  it("reaches the store also when a shorter one was on its way there", async () => {
    const { store, limits, createProcess, ask } = openLimits();
    const other = createProcess();
    const pause = store.pause.bind(store);
    let asked = 0;
    store.pause = async (sent) => {
      const at = asked++;
      // The first arrives while the second is on its way, which fails, as does the one after it.
      if (at < 2) await new Promise((end) => setTimeout(end, 200));
      if (at === 1 || at === 2) throw new Error("ECONNRESET");
      return pause(sent);
    };
    void limits.pause({ api: everyone }, { seconds: 5 });
    await pass(100);
    void limits.pause({ api: everyone }, { seconds: 60 });
    await pass(30 * SECOND);
    expect(await ask(other)).toBe(false);
  });

  it("holds in memory too where a limit has a number for the time without a store, and so does a reset", async () => {
    const whenStoreDown = { countInProcess: 2 };
    const limits = defineLimits(
      { api: rate(100, { minutes: 1 }, { whenStoreDown }) },
      { store: memory(), log: () => undefined },
    );
    const take = async () => (await limits.take({ api: "ada" })).ok;
    expect(await take()).toBe(true);
    await limits.pause({ api: "ada" }, { seconds: 30 });
    expect(await take()).toBe(false);
    await limits.reset({ api: "ada" });
    expect((await limits.inspect({ api: "ada" })).api?.left).toBe(100);
    expect(await take()).toBe(true);
  });

  it.each([
    ["its answer was lost", Network.LOSES_ANSWERS],
    ["it never reached the store", Network.HANGS],
  ])("ends with a reset, also when %s", async (_, network) => {
    const { store, limits, ask } = openLimits();
    store.network = network;
    void limits.pause({ api: everyone }, { minutes: 5 });
    await pass(2 * SECOND);
    store.network = Network.UP;
    await limits.reset({ api: everyone });
    await pass(20 * SECOND);
    expect(await ask()).toBe(true);
  });

  it("doesn't come back by a second try, after another process has ended it with a reset", async () => {
    const { store, limits, createProcess, ask } = openLimits();
    const other = createProcess();
    store.network = Network.LOSES_ANSWERS;
    void limits.pause({ api: everyone }, { minutes: 5 });
    await pass(2 * SECOND);
    store.network = Network.UP;
    expect(await ask(other)).toBe(false);
    await other.reset({ api: everyone });
    const before = store.calls.length;
    await pass(20 * SECOND);
    expect(store.calls.slice(before)).toContain("pause");
    expect(await ask(other)).toBe(true);
  });

  it("ends with a reset also while others are on their way to the store", async () => {
    const { store, limits } = openLimits();
    store.network = Network.LOSES_ANSWERS;
    for (const api of ["bob", "ada"]) void limits.pause({ api }, { minutes: 5 });
    await pass(2 * SECOND);
    store.network = Network.UP;
    store.answersAfterMs = 100;
    await pass(8 * SECOND + 50);
    const reset = follow(limits.reset({ api: "ada" }));
    await pass(20 * SECOND);
    expect(reset.answer).toBe(true);
    store.answersAfterMs = 0;
    expect((await limits.take({ api: "bob" })).ok).toBe(false);
    expect((await limits.take({ api: "ada" })).ok).toBe(true);
  });

  it("lets nobody in early when a cost of before is given back meanwhile", async () => {
    const limits = defineLimits(
      { api: rate(100, { seconds: 1 }, { counts: "calls" }) },
      { log: () => undefined },
    );
    const call = await limits.hold({ api: everyone }, { cost: { calls: 100 } });
    await limits.pause({ api: everyone }, { seconds: 30 });
    if (call.ok) {
      call.setCost({ calls: 0 });
      await call.end();
    }
    const ask = async () => (await limits.take({ api: everyone }, { cost: { calls: 1 } })).ok;
    expect(await ask()).toBe(false);
    await pass(30 * SECOND + 1);
    expect([await ask(), await ask()]).toEqual([true, false]);
  });

  it("refuses at once whoever wouldn't get in in time afterwards", async () => {
    const { limits } = openLimits({ overLimit: { waitUpTo: { seconds: 2 } } });
    await limits.pause({ api: everyone }, { milliseconds: 1500 });
    const asked = Array.from({ length: 10 }, () => follow(limits.take({ api: everyone })));
    await pass(0);
    const refused = asked.filter(({ answer }) => answer !== undefined);
    await pass(2 * SECOND);
    // One at the end of the pause, and then one every 100 ms.
    expect(asked.filter(({ answer }) => answer?.ok)).toHaveLength(5);
    expect(refused).toHaveLength(5);
  });

  it.each([
    ["when nothing was counted before", 0],
    ["when what was counted before is over in the same moment", 50],
  ])(
    "lets a line go on afterwards, one after the other and without a gap, %s",
    async (_, before) => {
      const waits = { overLimit: { waitUpTo: { seconds: 60 } } };
      const limits = defineLimits(
        { api: rate(50, { milliseconds: 500 }, waits) },
        { log: () => undefined },
      );
      const ask = () => follow(limits.take({ api: everyone }));
      for (let i = 0; i < before; i++) ask();
      await pass(0);
      await limits.pause({ api: everyone }, { milliseconds: 500 });
      const asked = Array.from({ length: 10 }, ask);
      await pass(499);
      expect(asked.filter(({ answer }) => answer !== undefined)).toEqual([]);
      await pass(500);
      for (const [i, { answer, afterMs = 0 }] of asked.entries()) {
        expect(answer?.ok).toBe(true);
        expect(Math.abs(afterMs - 500 - i * 10)).toBeLessThan(2 * (i + 1));
      }
    },
  );

  it.each([
    ["counted exactly", {}],
    ["at a pace", { burst: Burst.WHOLE_LIMIT }],
  ])(
    "lets the second one in after its own units, whatever the first one costs, %s",
    async (_, options) => {
      const waits = { overLimit: { waitUpTo: { milliseconds: 500 } }, counts: "units" } as const;
      const limits = defineLimits(
        { api: rate(10, { seconds: 1 }, { ...waits, ...options }) },
        { log: () => undefined },
      );
      await limits.pause({ api: everyone }, { milliseconds: 100 });
      const ask = (units: number) =>
        follow<Allowed<"api"> | Refused>(limits.take({ api: everyone }, { cost: { units } }));
      const [first, second, third] = [ask(7), ask(1), ask(2)];
      await pass(500);
      for (const [{ answer, afterMs = 0 }, expected] of [
        [first, 100],
        [second, 200],
        [third, 400],
      ] as const) {
        expect(answer?.ok).toBe(true);
        expect(Math.abs(afterMs - expected)).toBeLessThan(5);
      }
    },
  );

  it.each([{}, { seconds: 0 }, { seconds: Number.NaN }, { fortnights: 1 }, 30, undefined])(
    "makes none for a time that is %j, reports it, and never throws, since it comes from somebody else's API",
    async (time) => {
      const { limits, ask, notices } = openLimits();
      await limits.pause({ api: everyone }, time as never);
      expect(await ask()).toBe(true);
      expect(notices.map(({ code }) => code)).toEqual(["PAUSED"]);
      expect(notices[0]).toMatchObject({
        message: expect.stringContaining("no pause was made"),
        error: expect.any(LimitError),
      });
    },
  );

  it("rejects for a limit that isn't a rate", async () => {
    const { limits } = openLimits();
    const pause = limits.pause as (who: object, time: object) => Promise<void>;
    await expect(pause({ open: "ada" }, { seconds: 1 })).rejects.toThrow('"open" is not a rate');
  });
});
