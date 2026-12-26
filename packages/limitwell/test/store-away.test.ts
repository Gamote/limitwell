import { inspect as print } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import {
  concurrency,
  type Decision,
  defineLimits,
  Every,
  failures,
  LimitError,
  memory,
  NoConnection,
  type Notice,
  OverLimit,
  quota,
  rate,
  type Store,
  StoreDown,
  StoreDownError,
  skip,
} from "../src/index.ts";
import { Limiter } from "../src/limiter/limiter.ts";
import { readLimits, readLimitsOptions } from "../src/limiter/limits-options.ts";
import { MemoryStore } from "../src/stores/memory/memory.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();

function openLimits(
  whenStoreDown: StoreDown | { countInProcess: number } = StoreDown.COUNT_IN_PROCESS,
) {
  const store = new BreakableStore();
  const notices: Notice[] = [];
  const decisions: Decision[] = [];
  const createProcess = () =>
    defineLimits(
      {
        perUser: rate(3, { hours: 1 }, { whenStoreDown }),
        open: concurrency(3, { whenStoreDown }),
        signIns: failures(3, { hours: 1 }, { whenStoreDown, overLimit: "REFUSE" }),
      },
      {
        store: store.forOtherProcess(),
        log: (notice) => void notices.push(notice),
        observe: [{ decision: (decision) => void decisions.push(decision) }],
      },
    );
  const limits = createProcess();
  /** Asks until the store counts as away. */
  const breakStore = async (network: Network = Network.NO_CONNECTION) => {
    store.network = network;
    for (let i = 0; i < 5; i++) {
      const asked = follow(limits.take({ perUser: `somebody ${i}` }));
      await pass(store.deadlineMs + 1);
      void asked.answer?.ok;
    }
  };
  /** Until the question in the background has been answered. */
  const repairStore = async () => {
    store.network = Network.UP;
    await pass(5 * SECOND);
    void (await limits.take({ perUser: "somebody else" })).ok;
    await pass(10);
  };
  const codes = () => notices.map(({ code }) => code);
  return { store, limits, createProcess, breakStore, repairStore, codes, notices, decisions };
}

/** The next call arrives late, and its answer is lost with the connection. The store does all others as before. */
function arriveLateAndBreak<Asked, Answer>(
  ask: (asked: Asked) => Promise<Answer>,
  afterMs: number,
): (asked: Asked) => Promise<Answer> {
  let isNext = true;
  return async (asked) => {
    if (!isNext) return ask(asked);
    isNext = false;
    await new Promise((resolve) => setTimeout(resolve, afterMs));
    await ask(asked);
    throw new Error("The connection broke");
  };
}

describe("while the store is away", () => {
  const broken = [Network.NO_CONNECTION, Network.FAILS, Network.HANGS, Network.LOSES_ANSWERS];

  it.each(broken)("each process counts alone, and nobody gets an error: %s", async (network) => {
    const { limits, breakStore, codes } = openLimits();
    await breakStore(network);
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await limits.take({ perUser: "ada" })).ok);
    expect(answers).toEqual([true, true, true, false]);
    expect(codes()).toEqual(["STORE_DOWN"]);
  });

  it("says that no answer came, without a stack trace, since nothing was thrown", async () => {
    const { breakStore, notices } = openLimits();
    await breakStore(Network.HANGS);
    const { message, error } = notices[0] ?? {};
    const says = "No answer within 500 ms, the `deadline` of the store";
    expect(message).toContain(says);
    expect(error).toHaveProperty("stack", `Error: ${says}`);
  });

  it("the log names the reason once an error tells it, after it could only say that no answer came", async () => {
    const { store, limits, notices } = openLimits();
    const ask = async () => (await limits.take({ perUser: "ada" })).ok;
    // As a client that keeps its first commands until it is connected.
    store.network = Network.HANGS;
    void ask();
    await pass(400);
    void ask();
    await pass(200);
    store.network = Network.NO_CONNECTION;
    await ask();
    await pass(30 * MINUTE);
    expect(notices.map(({ message }) => message)).toEqual([
      expect.stringMatching(/^limitwell STORE_DOWN: .+No answer within 500 ms/),
      expect.stringMatching(/^limitwell STORE_DOWN: .+ECONNREFUSED$/),
    ]);
  });

  it("a call that was on its way when the connection was lost brings no line of its own", async () => {
    const { store, limits, notices } = openLimits();
    const ask = async () => (await limits.take({ perUser: "ada" })).ok;
    store.network = Network.HANGS;
    void ask();
    await pass(400);
    store.network = Network.NO_CONNECTION;
    await ask();
    await pass(30 * MINUTE);
    expect(notices.map(({ message }) => message)).toEqual([
      expect.stringMatching(/^limitwell STORE_DOWN: .+ECONNREFUSED$/),
    ]);
  });

  it("a single error right after the store has come back brings no line, whatever began the outage", async () => {
    const { store, limits, breakStore, repairStore, codes } = openLimits();
    await breakStore(Network.HANGS);
    await repairStore();
    for (const network of [Network.NO_CONNECTION, Network.UP]) {
      store.network = network;
      void (await limits.take({ perUser: "ada" })).ok;
      await pass(20);
    }
    await pass(30 * MINUTE);
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
  });

  it("a call that only got no answer doesn't take the reason out of a line that is still to come", async () => {
    const { store, limits, breakStore, repairStore, notices } = openLimits();
    const ask = async () => (await limits.take({ perUser: "ada" })).ok;
    await breakStore();
    await repairStore();
    store.network = Network.NO_CONNECTION;
    await ask();
    // From now on nobody hears anything, neither a request nor the question whether the store is back.
    store.network = Network.HANGS;
    await pass(30 * MINUTE);
    expect(notices.map(({ code }) => code)).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
    expect(notices.at(-1)?.message).toMatch(/ECONNREFUSED$/);
  });

  it("an outage that begins with an error has one line, also when the connection is gone then", async () => {
    const { store, limits, notices } = openLimits();
    for (const network of [Network.FAILS, Network.NO_CONNECTION]) {
      store.network = network;
      void (await limits.take({ perUser: "ada" })).ok;
    }
    await pass(30 * MINUTE);
    expect(notices.map(({ message }) => message)).toEqual([
      expect.stringMatching(/^limitwell STORE_DOWN: .+READONLY$/),
    ]);
  });

  it.each(broken)("a smaller number for each process holds: %s", async (network) => {
    const { limits, breakStore } = openLimits({ countInProcess: 1 });
    await breakStore(network);
    expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
    const refused = await limits.take({ perUser: "ada" });
    expect(refused).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    // What is left for this process says nothing about all of them.
    expect(refused.limits).toEqual({});
  });

  it.each(broken)("everybody passes with ALLOW, and nobody with REFUSE: %s", async (network) => {
    const allows = openLimits(StoreDown.ALLOW);
    await allows.breakStore(network);
    for (let i = 0; i < 10; i++)
      expect(await allows.limits.take({ perUser: "ada" })).toEqual({ ok: true, limits: {} });
    const refuses = openLimits(StoreDown.REFUSE);
    await refuses.breakStore(network);
    expect(await refuses.limits.take({ perUser: "ada" })).toEqual({
      ok: false,
      reason: "STORE_DOWN",
      limit: "perUser",
      canRetry: true,
      limits: {},
    });
  });

  it("a limit that only watches refuses nobody, also with REFUSE", async () => {
    const store = new BreakableStore();
    store.network = Network.NO_CONNECTION;
    const watches = { overLimit: OverLimit.LOG_ONLY, whenStoreDown: StoreDown.REFUSE } as const;
    const limits = defineLimits(
      { perUser: rate(3, { hours: 1 }, watches) },
      { store, log: () => undefined },
    );
    expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
  });

  it("a request waits one deadline at most, and after five of them nobody asks", async () => {
    const { store, limits } = openLimits();
    store.network = Network.HANGS;
    for (let i = 0; i < 5; i++) {
      const asked = follow(limits.take({ perUser: `somebody ${i}` }));
      await pass(store.deadlineMs - 1);
      expect(asked.answer).toBeUndefined();
      // An answer that is here already still counts, so the end comes one turn later.
      await pass(2);
      expect(asked.answer?.ok).toBe(true);
    }
    const sent = store.calls.length;
    for (let i = 0; i < 20; i++) void (await limits.take({ perUser: `later ${i}` })).ok;
    expect(store.calls).toHaveLength(sent);
  });

  it("nobody asks after the first one when there is no connection", async () => {
    const { store, limits } = openLimits();
    store.network = Network.NO_CONNECTION;
    void (await limits.take({ perUser: "ada" })).ok;
    const sent = store.calls.length;
    void (await limits.take({ perUser: "bob" })).ok;
    expect(await limits.inspect({})).toEqual({});
    expect(store.calls).toHaveLength(sent);
  });

  it("knows a lost connection also from a store that brings its own copy of limitwell", async () => {
    vi.resetModules();
    const copy: typeof import("../src/store.ts") = await import("../src/store.ts");
    expect(copy.NoConnection).not.toBe(NoConnection);
    const { store, limits } = openLimits();
    const check = vi.spyOn(store, "check");
    check.mockRejectedValue(new copy.NoConnection("ECONNREFUSED"));
    void (await limits.take({ perUser: "ada" })).ok;
    void (await limits.take({ perUser: "bob" })).ok;
    expect(check).toHaveBeenCalledOnce();
  });

  it("is told of a lost connection by an error like any other, also for who prints or extends it", () => {
    class NoPool extends NoConnection {}
    const [lost, noPool] = [new NoConnection("ECONNREFUSED"), new NoPool("closed")];
    expect(print(lost)).not.toContain("Symbol");
    expect([lost, noPool].map((error) => error instanceof NoConnection)).toEqual([true, true]);
    expect([lost, noPool].map((error) => error instanceof NoPool)).toEqual([false, true]);
    expect([undefined, null, "NoConnection", new Error("ECONNREFUSED")]).not.toContainEqual(
      expect.any(NoConnection),
    );
  });

  it("asks in the background every 5 seconds, also when that question hangs, and no request waits for it", async () => {
    const { store, limits, breakStore } = openLimits();
    await breakStore(Network.HANGS);
    const sent = store.checks.length;
    const askedAfter: number[] = [];
    for (let ms = 100; ms <= 20 * SECOND; ms += 100) {
      const known = store.checks.length;
      await pass(100);
      void (await limits.take({ perUser: `later ${ms}` })).ok;
      // In seconds, to the half.
      if (store.checks.length > known) askedAfter.push(Math.round(ms / 500) / 2);
    }
    // Each question waits for half a second too, and the next five begin after that.
    expect(askedAfter).toEqual([5, 10.5, 16]);
    const probes = store.checks.slice(sent);
    const limiters = probes.flatMap((check) => check.limits.map(({ limiter }) => limiter));
    expect(new Set(limiters)).toEqual(new Set(["question"]));
    // Else a store takes them for one check that came again, and has nothing to write.
    expect(new Set(probes.map(({ number }) => number)).size).toBe(askedAfter.length);
  });

  it("leaves it alone for 5 whole seconds again when an answer just in time was followed by more failures", async () => {
    const { store, limits, codes } = openLimits();
    const take = async () => (await limits.take({ perUser: "ada" })).ok;
    const failFiveTimes = async () => {
      store.network = Network.FAILS;
      for (let i = 0; i < 5; i++) await take();
    };
    store.answersAfterMs = 400;
    const inTime = take();
    await failFiveTimes();
    await pass(400);
    await inTime;
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
    await failFiveTimes();
    const known = store.checks.length;
    await pass(5 * SECOND - 1);
    await take();
    expect(store.checks).toHaveLength(known);
    await pass(1);
    await take();
    expect(store.checks).toHaveLength(known + 1);
  });

  it("asks soon after a lost connection and then less and less often, however many calls it broke", async () => {
    const { store, limits } = openLimits();
    store.network = Network.NO_CONNECTION;
    const take = async () => (await limits.take({ perUser: "ada" })).ok;
    await Promise.all(Array.from({ length: 50 }, take));
    const askedAfterMs: number[] = [];
    let known = store.calls.length;
    for (let ms = 10; ms <= 4000; ms += 10) {
      await pass(10);
      await take();
      if (store.calls.length > known) askedAfterMs.push(ms);
      known = store.calls.length;
    }
    expect(askedAfterMs).toEqual([10, 30, 70, 150, 310, 630, 1270, 2270, 3270]);
    store.network = Network.UP;
    await pass(SECOND);
    await take();
    await pass(1);
    store.network = Network.NO_CONNECTION;
    await take();
    known = store.checks.length;
    store.network = Network.UP;
    // The one before is over, so this one begins anew.
    await pass(10);
    await take();
    await pass(1);
    await take();
    const asked = store.checks.slice(known).flatMap((check) => check.limits);
    expect(asked.map(({ limiter }) => limiter)).toEqual(["question", "limits"]);
  });

  it("isn't back while it can only read, as a replica can", async () => {
    const { store, limits, breakStore, repairStore, codes } = openLimits();
    const { check } = store;
    await breakStore();
    store.check = async () => Promise.reject(new Error("READONLY"));
    await repairStore();
    await expect(limits.inspect({ perUser: "ada" })).rejects.toThrow(StoreDownError);
    expect(codes()).toEqual(["STORE_DOWN"]);
    store.check = check;
    await repairStore();
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
  });

  describe("a full store, which still answers what takes no room", () => {
    /** Each has something to end, to look at or to be refused for. */
    async function fillStore() {
      const opened = openLimits();
      const { store, limits } = opened;
      for (let i = 0; i < 3; i++) void (await limits.take({ perUser: "used up" })).ok;
      const held = await limits.hold({ open: "ada" });
      const attempt = await limits.hold({ signIns: "ada" });
      store.network = Network.FULL;
      const letIn = async (perUser: string) => (await limits.take({ perUser })).ok;
      return { ...opened, held, attempt, letIn };
    }
    type Full = Awaited<ReturnType<typeof fillStore>>;

    const answered: Record<string, (full: Full) => Promise<unknown>> = {
      "a refusal": async ({ limits }) => (await limits.take({ perUser: "used up" })).ok,
      "a look": ({ limits }) => limits.inspect({ perUser: "ada" }),
      "a reset": ({ limits }) => limits.reset({ perUser: "used up" }),
      "the end of open work": async ({ held }) => held.ok && (await held.end()),
      "the end of an attempt": async ({ attempt }) =>
        attempt.ok && (await attempt.end({ failed: true })),
      "a place that lives on": () => pass(10 * SECOND),
    };

    it.each(Object.keys(answered))("isn't back with %s", async (what) => {
      const full = await fillStore();
      expect(await full.letIn("bob")).toBe(true);
      const known = full.store.calls.length;
      await answered[what]?.(full);
      expect(full.store.calls.length).toBeGreaterThan(known);
      expect(full.codes()).toEqual(["STORE_DOWN"]);
    });

    it("is left alone after five failures, however much it answers in between", async () => {
      const { store, limits, letIn } = await fillStore();
      for (let i = 0; i < 5; i++) {
        await letIn(`somebody ${i}`);
        for (let look = 0; look < 3; look++)
          await limits.inspect({ perUser: "ada" }).catch(() => undefined);
      }
      const known = store.calls.length;
      for (let i = 0; i < 100; i++) expect(await letIn(`another ${i}`)).toBe(true);
      expect(store.calls).toHaveLength(known);
    });

    it("is asked once in five seconds whether it counts again, however much it answers", async () => {
      const { store, limits, letIn } = await fillStore();
      await letIn("bob");
      const known = store.checks.length;
      const look = () => limits.inspect({ perUser: "ada" });
      for (let i = 0; i < 20; i++) await look();
      expect(store.checks).toHaveLength(known + 1);
      await pass(5 * SECOND);
      await look();
      expect(store.checks).toHaveLength(known + 2);
    });

    it("is back with the first one whom it counts", async () => {
      const { store, codes, letIn } = await fillStore();
      await letIn("bob");
      store.network = Network.UP;
      expect(codes()).toEqual(["STORE_DOWN"]);
      await letIn("bob");
      expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
    });

    it("is back when it has room again also when nobody is let in", async () => {
      const { store, limits, codes, letIn } = await fillStore();
      await letIn("bob");
      await limits.inspect({ perUser: "ada" });
      store.network = Network.UP;
      await pass(5 * SECOND);
      await limits.inspect({ perUser: "ada" });
      await pass(1);
      expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
    });
  });

  it("is back with any answer in time when it was only too slow", async () => {
    const { store, limits, codes } = openLimits();
    store.network = Network.HANGS;
    const asked = follow(limits.take({ perUser: "ada" }));
    await pass(store.deadlineMs + 1);
    expect(asked.answer?.ok).toBe(true);
    store.network = Network.UP;
    await limits.inspect({ perUser: "ada" });
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
  });

  it("asks soon when a store that was too slow loses its connection too", async () => {
    const { store, limits, breakStore } = openLimits();
    await breakStore(Network.HANGS);
    store.network = Network.NO_CONNECTION;
    const take = async () => (await limits.take({ perUser: "ada" })).ok;
    await pass(5 * SECOND);
    await take();
    await pass(10);
    store.network = Network.UP;
    await take();
    await pass(1);
    await take();
    expect(store.calls.at(-1)).toBe("check");
  });

  it("its own number still holds when the limit is raised meanwhile, also when both were the same", async () => {
    let size = 2;
    const store = new BreakableStore();
    const limits = defineLimits(
      {
        open: concurrency(() => size, {
          fallback: 1,
          whenStoreDown: { countInProcess: 2 },
          overLimit: { waitUpTo: { seconds: 60 } },
        }),
      },
      { store, log: () => undefined },
    );
    const asked = Array.from({ length: 10 }, () => follow(limits.hold({ open: "ada" })));
    await pass(10);
    store.network = Network.NO_CONNECTION;
    size = 8;
    await pass(3 * SECOND);
    expect(asked.filter(({ answer }) => answer?.ok)).toHaveLength(2);
  });

  it("the open work and the attempts of the process still count, and their end frees the place in both", async () => {
    const { store, limits, createProcess, breakStore, repairStore } = openLimits();
    const works = await Promise.all([1, 2].map(() => limits.hold({ open: "ada", signIns: "ada" })));
    await breakStore();
    const third = await limits.hold({ open: "ada" });
    expect(third.ok).toBe(true);
    expect((await limits.hold({ open: "ada" })).ok).toBe(false);
    works.push(await limits.hold({ open: "bob", signIns: "ada" }));
    expect(works[2]?.ok).toBe(true);
    expect((await limits.hold({ signIns: "ada" })).ok).toBe(false);
    for (const work of works) if (work.ok) await work.end({ failed: false });
    expect((await limits.run({ open: "ada" }, () => 1)).ok).toBe(true);
    await repairStore();
    // The third one goes on, and the store has got to know it.
    expect(await createProcess().inspect({ open: "ada", signIns: "ada" })).toMatchObject({
      open: { left: 2 },
      signIns: { left: 3 },
    });
    expect(store.network).toBe(Network.UP);
  });

  it("all open work still counts for whoever asks in the moment in which it went, however much there is", async () => {
    const { limits, store } = openLimits();
    const callers = Array.from({ length: 300 }, (_, i) => `caller ${i}`);
    for (const caller of callers)
      for (let i = 0; i < 3; i++) void (await limits.hold({ open: caller })).ok;
    store.network = Network.NO_CONNECTION;
    // Those behind the first hundred ask before the first ones do.
    const more = await Promise.all(callers.toReversed().map((open) => limits.hold({ open })));
    expect(more.filter(({ ok }) => ok)).toHaveLength(0);
  });

  it("work that ends in the moment in which it went leaves no place behind", async () => {
    const { limits, store } = openLimits();
    const callers = Array.from({ length: 300 }, (_, i) => `caller ${i}`);
    const works = [];
    for (const open of callers) works.push(await limits.hold({ open }));
    store.network = Network.NO_CONNECTION;
    const asked = limits.hold({ open: "somebody else" });
    // While this process takes over what is open, those behind the first hundred end.
    for (const [i, work] of works.toReversed().entries()) {
      if (i % 10 === 0) await Promise.resolve();
      if (work.ok) void work.end();
    }
    void (await asked).ok;
    await pass(SECOND);
    const again = [];
    for (const open of callers)
      for (let i = 0; i < 3; i++) again.push((await limits.hold({ open })).ok);
    expect(again.filter((ok) => !ok)).toHaveLength(0);
  });

  it("names the outcome of each limit for observers, and which one refused", async () => {
    const { limits, breakStore, decisions } = openLimits();
    await breakStore();
    for (let i = 0; i < 4; i++)
      void (await limits.run({ perUser: "ada", open: "ada" }, () => i)).ok;
    const outcomes = decisions
      .slice(-2)
      .map(({ limits: all }) => all.map(({ outcome }) => outcome));
    expect(outcomes).toEqual([
      ["WITHOUT_STORE", "WITHOUT_STORE"],
      ["REFUSED", "WITHOUT_STORE"],
    ]);
  });

  it("says which limit is looser when more callers come than one process remembers, and only then", async () => {
    const store = new BreakableStore();
    const told: Notice[] = [];
    const limiter = new Limiter(
      readLimits({ perUser: quota(3, Every.DAY) }),
      readLimitsOptions({ store, log: (notice) => void told.push(notice) }),
      new MemoryStore(100),
    );
    const askForMany = async () => {
      for (let i = 0; i < 101; i++) await limiter.decide({ perUser: i }, {});
    };
    // It keeps what the store said last, and nobody gets in for what it drops of that.
    await askForMany();
    expect(told).toEqual([]);
    store.network = Network.NO_CONNECTION;
    await askForMany();
    expect(told.map(({ code, limit }) => [code, limit])).toEqual([
      ["STORE_DOWN", undefined],
      ["STORE_FORGETS", "perUser"],
    ]);
    expect(told[1]?.message).toContain("more callers came than this process remembers");
  });

  it("lets in who waits when a caller is reset, although the store can't be told", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { perUser: rate(1, { hours: 1 }, { overLimit: { waitUpTo: { hours: 2 } } }) },
      { store, log: () => undefined },
    );
    store.network = Network.NO_CONNECTION;
    void (await limits.take({ perUser: "ada" })).ok;
    const waits = follow(limits.take({ perUser: "ada" }));
    await pass(10);
    expect(waits.answer).toBeUndefined();
    await expect(limits.reset({ perUser: "ada" })).rejects.toThrow("The store is away");
    await pass(10);
    expect(waits.answer?.ok).toBe(true);
  });

  it("inspect and reset say so instead of guessing", async () => {
    const { limits, breakStore } = openLimits();
    await breakStore();
    const down = { name: "StoreDownError", cause: { name: "NoConnection" } };
    await expect(limits.inspect({ perUser: "ada" })).rejects.toMatchObject(down);
    await expect(limits.reset({ perUser: "ada" })).rejects.toMatchObject(down);
  });

  it("a request that only the number of one process can't hold may come again", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      {
        tokens: rate(
          100,
          { minutes: 1 },
          { counts: "tokens", whenStoreDown: { countInProcess: 10 } },
        ),
      },
      { store, log: () => undefined },
    );
    store.network = Network.NO_CONNECTION;
    const ask = (tokens: number) => limits.take({ tokens: "ada" }, { cost: { tokens } });
    expect(await ask(50)).toMatchObject({ ok: false, reason: "STORE_DOWN", canRetry: true });
    expect(await ask(101)).toMatchObject({
      ok: false,
      reason: "NEVER_FITS",
      canRetry: false,
      limits: { tokens: { left: 0 } },
    });
  });
});

describe("when the store is back", () => {
  it("still lets others in half a minute after a process has died, and not before", async () => {
    const { store, createProcess } = openLimits();
    const dead = createProcess();
    for (let i = 0; i < 3; i++) void (await dead.hold({ open: "ada", signIns: "ada" })).ok;
    // Nothing that it sends arrives any more.
    const { process } = store.checks[0] as { readonly process: string };
    const renew = store.renew.bind(store);
    store.renew = async (renewed) => (renewed.process === process ? [] : renew(renewed));
    const other = createProcess();
    await pass(29 * SECOND);
    expect((await other.hold({ open: "ada" })).ok).toBe(false);
    await pass(2 * SECOND);
    expect((await other.hold({ open: "ada" })).ok).toBe(true);
    // And nobody knows how its attempts have ended.
    expect((await other.inspect({ signIns: "ada" })).signIns?.left).toBe(0);
  });

  it("isn't asked about nothing when work costs something else that only this process counts", async () => {
    const store = new BreakableStore();
    const allowed = {
      tokens: rate(10, { hours: 1 }, { counts: "tokens" }),
      open: concurrency(3, { whenStoreDown: StoreDown.ALLOW }),
    };
    const limits = defineLimits(allowed, { store, log: () => undefined });
    store.network = Network.FAILS;
    const held = await limits.hold({ tokens: "ada", open: "ada" }, { cost: { tokens: 5 } });
    store.network = Network.UP;
    if (!held.ok) throw new Error("It was refused");
    held.setCost({ tokens: 1 });
    await held.end();
    await pass(10 * SECOND);
    expect(store.calls.filter((call) => call === "finish")).toHaveLength(1);
  });

  it("hears of no end of work that it never knew", async () => {
    const { limits, store, breakStore, repairStore } = openLimits();
    await breakStore();
    const held = await limits.hold({ open: "ada", signIns: "ada" });
    if (held.ok) await held.end({ failed: false });
    await repairStore();
    await pass(10 * SECOND);
    expect(store.calls).not.toContain("finish");
  });

  it("counts there again, and says so once", async () => {
    const { limits, breakStore, repairStore, codes } = openLimits();
    void (await limits.take({ perUser: "ada" })).ok;
    await breakStore();
    // A place that the store never knew isn't one that it has lost.
    void (await limits.hold({ open: "ada" })).ok;
    await repairStore();
    expect(await limits.inspect({ perUser: "ada", open: "ada" })).toMatchObject({
      perUser: { left: 2 },
      open: { left: 2 },
    });
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
  });

  it("ends the log with what holds, also when the store goes again within the hour", async () => {
    const { breakStore, repairStore, codes } = openLimits();
    await breakStore();
    await repairStore();
    await pass(10 * MINUTE);
    await breakStore();
    await pass(SECOND);
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
    await repairStore();
    await pass(SECOND);
    expect(codes().slice(3)).toEqual(["STORE_BACK"]);
  });

  it("writes that also when only one request has noticed it", async () => {
    const { limits, store, breakStore, repairStore, codes } = openLimits();
    await breakStore();
    await repairStore();
    await pass(10 * MINUTE);
    store.network = Network.NO_CONNECTION;
    void (await limits.take({ perUser: "ada" })).ok;
    await pass(SECOND);
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
  });

  it("writes one pair of lines an hour when a single answer fails now and then, also with few requests", async () => {
    const { limits, store, codes } = openLimits();
    for (let request = 0; request < 150; request++) {
      store.network = request % 3 === 0 ? Network.FAILS : Network.UP;
      void (await limits.take({ perUser: "ada" })).ok;
      await pass(20 * SECOND);
    }
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
  });

  it("ends the log with what holds when the app closes", async () => {
    const { limits, breakStore, repairStore, codes } = openLimits();
    await breakStore();
    await repairStore();
    await breakStore();
    await limits.close({ within: { seconds: 0 } });
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
    await pass(2 * MINUTE);
    expect(codes()).toHaveLength(3);
  });

  it("ends the log with what holds after a minute at most when the store goes again at once", async () => {
    const { breakStore, repairStore, codes, notices } = openLimits();
    await breakStore();
    await repairStore();
    await breakStore();
    const before = codes();
    await pass(MINUTE);
    expect(before).toEqual(["STORE_DOWN", "STORE_BACK"]);
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
    // One question of the first outage was written, and all others since then.
    expect(notices.at(-1)?.count).toBeGreaterThan(1);
  });

  it("writes nothing more when the store is back before that minute is over", async () => {
    const { breakStore, repairStore, codes } = openLimits();
    await breakStore();
    await repairStore();
    await breakStore();
    await repairStore();
    await pass(50 * MINUTE);
    expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
  });

  it("doesn't fill the log when the connection comes and goes all the time", async () => {
    const { breakStore, repairStore, codes } = openLimits();
    const from = performance.now();
    for (let i = 0; i < 100; i++) {
      await breakStore();
      await repairStore();
    }
    const minutes = (performance.now() - from) / MINUTE;
    expect(minutes).toBeGreaterThan(5);
    expect(codes().length).toBeLessThanOrEqual(2 * Math.ceil(minutes));
    await breakStore();
    await pass(MINUTE);
    expect(codes().at(-1)).toBe("STORE_DOWN");
  });

  it("isn't left alone again for what had failed before", async () => {
    const { store, limits, breakStore, repairStore } = openLimits();
    await breakStore(Network.FAILS);
    await repairStore();
    store.network = Network.FAILS;
    void (await limits.take({ perUser: "ada" })).ok;
    store.network = Network.UP;
    expect(await limits.take({ perUser: "ada" })).toMatchObject({
      limits: { perUser: { left: 2 } },
    });
  });

  it("forgets with `reset` what only this process has counted, and says that there was something", async () => {
    const { limits, breakStore, repairStore } = openLimits();
    await breakStore();
    void (await limits.take({ perUser: "ada" })).ok;
    await repairStore();
    expect(await limits.reset({ perUser: "ada" })).toBe(true);
    expect(await limits.reset({ perUser: "ada" })).toBe(false);
  });

  it("hears of two corrections in the order in which they were made", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { tokens: rate(100, { hours: 1 }, { counts: "tokens" }) },
      { store, log: () => undefined },
    );
    const work = await limits.hold({ tokens: "ada" }, { cost: { tokens: 60 } });
    if (!work.ok) throw new Error("There was room");
    store.network = Network.FAILS;
    work.setCost({ tokens: 90 });
    await work.end();
    store.network = Network.UP;
    work.setCost({ tokens: 20 });
    await pass(20 * SECOND);
    expect((await limits.inspect({ tokens: "ada" })).tokens?.left).toBe(80);
  });

  describe("and is told of much that has ended meanwhile, 10 ms away", () => {
    /** Work that has ended without a connection, and how many ends are on their way to the store at each moment. */
    async function endWithoutStore(count: number) {
      const store = new BreakableStore();
      const allowed = { open: concurrency(1000), perUser: rate(10_000, { hours: 1 }) };
      const createProcess = () =>
        defineLimits(allowed, { store: store.forOtherProcess(), log: () => undefined });
      const limits = createProcess();
      const works = await Promise.all(
        Array.from({ length: count }, () => limits.hold({ open: "ada" })),
      );
      store.network = Network.NO_CONNECTION;
      for (const work of works) if (work.ok) await work.end();
      const finish = store.finish.bind(store);
      const atOnce: number[] = [];
      let underWay = 0;
      let refusesFrom = Number.POSITIVE_INFINITY;
      store.finish = async (asked) => {
        atOnce[underWay === 0 ? atOnce.length : atOnce.length - 1] = ++underWay;
        const isRefused = atOnce.length > refusesFrom && underWay !== 2;
        try {
          if (!isRefused) return await finish(asked);
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("OOM command not allowed when used memory > 'maxmemory'");
        } finally {
          underWay--;
        }
      };
      /** From the next group on, all but the second of each. */
      const refuseEnds = () => {
        refusesFrom = atOnce.length;
      };
      store.answersAfterMs = 10;
      store.network = Network.UP;
      /** The next request finds out that the store is back. */
      const comeBack = async () => {
        await pass(SECOND);
        void limits.take({ perUser: "somebody" }).then(({ ok }) => ok);
        await pass(20);
      };
      return { store, limits, createProcess, atOnce, refuseEnds, comeBack };
    }

    it("hears of one end first, and then of four at once", async () => {
      const { createProcess, atOnce, comeBack } = await endWithoutStore(400);
      await comeBack();
      await pass(SECOND);
      const left = follow(createProcess().inspect({ open: "ada" }));
      await pass(20);
      expect(left.answer?.open?.left).toBe(1000);
      expect(atOnce.slice(0, 4)).toEqual([1, 4, 4, 4]);
      expect(Math.max(...atOnce)).toBe(4);
    });

    it("hears of four at once also when they are repeated after a late renewal of their places", async () => {
      const { store, limits, createProcess, atOnce } = await endWithoutStore(0);
      store.answersAfterMs = 0;
      const works = await Promise.all(
        Array.from({ length: 100 }, () => limits.hold({ open: "ada" })),
      );
      store.arrivesAfterMs = { renew: 1000 };
      await pass(10 * SECOND + 501);
      store.arrivesAfterMs = {};
      for (const work of works) if (work.ok) await work.end();
      store.answersAfterMs = 10;
      const before = atOnce.length;
      await pass(SECOND);
      const left = follow(createProcess().inspect({ open: "ada" }));
      await pass(20);
      expect(left.answer?.open?.left).toBe(1000);
      expect(atOnce.slice(before, before + 3)).toEqual([1, 4, 4]);
      expect(Math.max(...atOnce.slice(before))).toBe(4);
    });

    it("hears of one at a time for as long as it doesn't take all of them", async () => {
      const { atOnce, refuseEnds, comeBack } = await endWithoutStore(100);
      await comeBack();
      const before = atOnce.length;
      refuseEnds();
      await pass(50);
      expect(atOnce.slice(before - 1, before + 3)).toEqual([4, 4, 1, 1]);
    });

    it("hears at once also of what ended meanwhile, when its first try has failed", async () => {
      const { store, limits, createProcess, comeBack } = await endWithoutStore(100);
      const held = await limits.hold({ open: "bob" });
      await comeBack();
      const finish = store.finish;
      store.finish = async () => {
        store.finish = finish;
        throw new Error("The connection broke");
      };
      if (held.ok) await held.end();
      await pass(SECOND);
      const left = follow(createProcess().inspect({ open: "bob" }));
      await pass(20);
      expect(left.answer?.open?.left).toBe(1000);
    });
  });

  it("hears an end once more only when a check or a renewal of that work had failed", async () => {
    const store = new BreakableStore();
    const allowed = { open: concurrency(1000), perUser: rate(1000, { hours: 1 }) };
    const limits = defineLimits(allowed, { store, log: () => undefined });
    const hold = () => limits.hold({ open: "ada" });
    const works = await Promise.all(Array.from({ length: 101 }, hold));
    store.network = Network.NO_CONNECTION;
    // The first hundred are renewed in one call, which fails. After that nothing is sent, neither for the last one nor
    // for work that begins.
    await pass(10 * SECOND);
    works.push(await hold());
    store.network = Network.UP;
    await pass(SECOND);
    void (await limits.take({ perUser: "somebody" })).ok;
    await pass(1);
    store.calls.length = 0;
    for (const work of works) if (work.ok) await work.end();
    const countEnds = () => store.calls.filter((call) => call === "finish").length;
    expect(countEnds()).toBe(102);
    await pass(MINUTE);
    expect(countEnds()).toBe(202);
  });

  it("hears what work without a place gives back before the next question, which needs it", async () => {
    const store = new BreakableStore();
    const tokens = rate(100, { minutes: 1 }, { counts: "tokens" });
    const limits = defineLimits(
      { tokens, requests: rate(5, { minutes: 1 }) },
      { store, log: () => undefined },
    );
    const held = await limits.hold({ tokens: "ada" }, { cost: { tokens: 100 } });
    store.network = Network.NO_CONNECTION;
    void (await limits.take({ requests: "bob" })).ok;
    store.network = Network.UP;
    await pass(20 * SECOND);
    store.calls.length = 0;
    if (held.ok) held.setCost({ tokens: 0 });
    if (held.ok) void held.end();
    void (await limits.take({ tokens: "ada" }, { cost: { tokens: 50 } })).ok;
    expect(store.calls).toEqual(["finish", "check"]);
  });

  it("knows the open work before anybody else is let in on top, however much there is", async () => {
    const { limits, store, createProcess, breakStore } = openLimits();
    await breakStore();
    for (let i = 0; i < 250; i++) void (await limits.hold({ open: `caller ${i}` })).ok;
    const works = await Promise.all([1, 2, 3].map(() => limits.hold({ open: "ada" })));
    expect(works.every(({ ok }) => ok)).toBe(true);
    store.network = Network.UP;
    store.answersAfterMs = 20;
    await pass(5 * SECOND);
    void limits.take({ perUser: "somebody" }).then(({ ok }) => ok);
    await pass(25);
    const next = follow(limits.hold({ open: "ada" }));
    await pass(100);
    expect(next.answer?.ok).toBe(false);
    store.answersAfterMs = 0;
    expect((await createProcess().inspect({ open: "ada" })).open?.left).toBe(0);
    for (const work of works) if (work.ok) await work.end();
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(3);
  });

  it("hears at once that known places live, since the outage took most of their time", async () => {
    const { store, limits, createProcess, breakStore, repairStore } = openLimits();
    for (let i = 0; i < 3; i++) void (await limits.hold({ open: "ada" })).ok;
    await pass(11 * SECOND);
    // They were renewed after 10 seconds, so they last until the fortieth.
    await breakStore();
    await pass(22 * SECOND);
    await repairStore();
    store.network = Network.FAILS;
    await pass(2 * SECOND);
    store.network = Network.UP;
    expect((await createProcess().hold({ open: "ada" })).ok).toBe(false);
  });

  it("hears of no end before it knows all open work, or others would get in on top", async () => {
    const store = new BreakableStore();
    const createProcess = () =>
      defineLimits(
        { open: concurrency(1) },
        { store: store.forOtherProcess(), log: () => undefined },
      );
    const [limits, other] = [createProcess(), createProcess()];
    const first = await limits.hold({ open: "ada" });
    store.network = Network.NO_CONNECTION;
    if (first.ok) await first.end();
    expect((await limits.hold({ open: "ada" })).ok).toBe(true);
    const renew = store.renew.bind(store);
    store.renew = async () => {
      throw new Error("ECONNRESET");
    };
    store.network = Network.UP;
    await pass(12 * SECOND);
    expect((await other.hold({ open: "ada" })).ok).toBe(false);
    store.renew = renew;
    await pass(10 * SECOND);
    expect((await other.inspect({ open: "ada" })).open?.left).toBe(0);
  });

  it("counts an attempt once that it has given up on, also when its process renews it again", async () => {
    const { store, limits, createProcess } = openLimits();
    const other = createProcess();
    const left = async () => (await other.inspect({ signIns: "ada" })).signIns?.left;
    const attempt = await limits.hold({ signIns: "ada" });
    const renew = store.renew.bind(store);
    store.renew = async () => {
      throw new Error("ECONNRESET");
    };
    await pass(31 * SECOND);
    expect(await left()).toBe(2);
    store.renew = renew;
    await pass(10 * SECOND);
    expect(await left()).toBe(2);
    if (attempt.ok) await attempt.end({ failed: true });
    expect(await left()).toBe(2);
  });

  it("gets to know what ended, failed and cost another amount meanwhile", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { tokens: rate(100, { hours: 1 }, { counts: "tokens" }), signIns: failures(3, { hours: 1 }) },
      { store, log: () => undefined },
    );
    const who = { tokens: "ada", signIns: "ada" };
    const work = await limits.hold(who, { cost: { tokens: 60 } });
    store.network = Network.NO_CONNECTION;
    if (work.ok) {
      work.setCost({ tokens: 90 });
      await work.end({ failed: true });
      work.setCost({ tokens: 20 });
    }
    await pass(5 * SECOND);
    store.network = Network.UP;
    await pass(10 * SECOND);
    expect(await limits.inspect(who)).toMatchObject({ tokens: { left: 80 }, signIns: { left: 2 } });
  });

  it("hears corrections of one work in their order, also when two things send them at once", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { tokens: rate(100, { hours: 1 }, { counts: "tokens" }) },
      { store, log: () => undefined },
    );
    const other = defineLimits(
      { tokens: rate(100, { hours: 1 }, { counts: "tokens" }) },
      { store: store.forOtherProcess() },
    );
    const work = await limits.hold({ tokens: "ada" }, { cost: { tokens: 10 } });
    store.network = Network.NO_CONNECTION;
    if (work.ok) await work.end();
    for (const tokens of [90, 20, 70, 40]) {
      if (work.ok) work.setCost({ tokens });
      await pass(1);
    }
    store.network = Network.UP;
    store.answersAfterMs = 50;
    // They leave when the store is found again, and the close comes while the first of them is under way.
    const sent = store.calls.length;
    while (!store.calls.slice(sent).includes("finish")) await pass(10);
    void limits.close({ within: { seconds: 5 } });
    await pass(10 * SECOND);
    store.answersAfterMs = 0;
    expect((await other.inspect({ tokens: "ada" })).tokens?.left).toBe(60);
  });

  it("writes its places anew into a store that has lost everything, however many, and reports it", async () => {
    const { store, limits, notices } = openLimits();
    const callers = Array.from({ length: 250 }, (_, i) => `caller ${i}`);
    const left = async () => {
      const states = await Promise.all(callers.map((open) => limits.inspect({ open })));
      return new Set(states.map(({ open }) => open?.left));
    };
    for (const open of callers) void (await limits.hold({ open })).ok;
    store.loseEverything();
    expect(await left()).toEqual(new Set([3]));
    await pass(10 * SECOND);
    expect(await left()).toEqual(new Set([2]));
    expect(notices.map(({ code, limit }) => [code, limit])).toEqual([["STORE_FORGETS", "open"]]);
  });

  it("sends an end no longer than the store knows it again, counted from the first try", async () => {
    const store = Object.assign(new BreakableStore(), { deadline: { seconds: 5 } });
    const limits = defineLimits(
      { tokens: rate(100, { hours: 1 }, { counts: "tokens" }) },
      { store, log: () => undefined },
    );
    const work = await limits.hold({ tokens: "ada" }, { cost: { tokens: 60 } });
    await pass(3 * SECOND);
    store.network = Network.LOSES_ANSWERS;
    if (work.ok) void work.end();
    if (work.ok) work.setCost({ tokens: 20 });
    // The next time that something is sent is in 5 seconds, 117 after the first try. It may then arrive 5 later.
    await pass(112 * SECOND);
    store.network = Network.UP;
    const sentBefore = store.calls.filter((name) => name === "finish").length;
    await pass(20 * SECOND);
    expect(store.calls.filter((name) => name === "finish")).toHaveLength(sentBefore);
    expect(await limits.inspect({ tokens: "ada" })).toMatchObject({ tokens: { left: 80 } });
  });
});

describe("a store that refuses one correction and does everything else", () => {
  /** As a full Redis does, which can't add anything and still lets places go. */
  function openFullStore() {
    const store = new BreakableStore();
    const refused: number[] = [];
    const finish = store.finish.bind(store);
    let isFull = true;
    store.finish = async (job) => {
      if (!isFull || job.parts.every(({ limit }) => limit.name !== "tokens")) return finish(job);
      refused.push(performance.now());
      throw new Error("OOM");
    };
    const limits = defineLimits(
      {
        tokens: rate(100, { hours: 1 }, { counts: "tokens" }),
        open: concurrency(1),
        api: rate(1e6, { hours: 1 }),
      },
      { store, log: () => undefined },
    );
    const correct = (caller: string, tokens: number) =>
      limits.run({ tokens: caller }, (held) => held.setCost({ tokens }), { cost: { tokens: 50 } });
    /** While others ask, and get their answers. */
    const passWithTraffic = async (seconds: number, perSecond = 10) => {
      for (let i = 0; i < seconds * 10; i++) {
        for (let j = 0; j < perSecond / 10; j++)
          void limits.take({ api: "eve" }).then(({ ok }) => ok);
        await pass(100);
      }
    };
    const makeRoom = () => {
      isFull = false;
    };
    return { store, limits, refused, correct, passWithTraffic, makeRoom };
  }

  it("still hears that all places live", async () => {
    const { limits, correct, passWithTraffic } = openFullStore();
    void (await limits.hold({ open: "nightly" })).ok;
    await correct("bob", 10);
    await passWithTraffic(35, 200);
    expect((await limits.hold({ open: "nightly" })).ok).toBe(false);
  });

  it("still hears that all places live when it takes long to refuse each of many", async () => {
    const { store, limits, correct, passWithTraffic } = openFullStore();
    const finish = store.finish.bind(store);
    store.finish = async (job) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return finish(job);
    };
    void (await limits.hold({ open: "nightly" })).ok;
    // Between answers, or the store would count as away, and be told of all places when it is back.
    for (let i = 0; i < 100; i++) {
      void correct(`bob ${i}`, 10);
      await passWithTraffic(0.1, 40);
    }
    // One round of refusals takes 40 seconds, and a place that nobody renews lasts for 30.
    await passWithTraffic(25, 40);
    expect((await limits.hold({ open: "nightly" })).ok).toBe(false);
  });

  it("is asked again as soon as it is back from an outage, in which it may have got room", async () => {
    const { store, limits, refused, correct, passWithTraffic, makeRoom } = openFullStore();
    await correct("bob", 10);
    // With so many answers between them, the refusals don't make it count as away.
    await passWithTraffic(3, 100);
    expect(refused).toHaveLength(6);
    store.network = Network.NO_CONNECTION;
    await passWithTraffic(1);
    makeRoom();
    store.network = Network.UP;
    await passWithTraffic(5);
    expect((await limits.inspect({ tokens: "bob" })).tokens?.left).toBeGreaterThanOrEqual(90);
  });

  it("is asked a few times, then every ten seconds and not after each answer, and gets it as soon as it can", async () => {
    const { limits, refused, correct, passWithTraffic, makeRoom } = openFullStore();
    await correct("bob", 10);
    await passWithTraffic(10);
    expect(refused.length).toBeLessThanOrEqual(8);
    refused.length = 0;
    await passWithTraffic(60);
    expect(refused.length).toBeGreaterThanOrEqual(5);
    expect(refused.length).toBeLessThanOrEqual(7);
    makeRoom();
    await passWithTraffic(11);
    expect((await limits.inspect({ tokens: "bob" })).tokens?.left).toBeGreaterThanOrEqual(90);
  });

  it("hears of an end with one of its next answers when only a few calls fail", async () => {
    const { store, limits, passWithTraffic } = openFullStore();
    const held = await limits.hold({ open: "nightly" });
    const finish = store.finish.bind(store);
    let asked = 0;
    store.finish = async (job) => {
      if (asked++ < 3) throw new Error("ECONNRESET");
      return finish(job);
    };
    if (held.ok) await held.end();
    await passWithTraffic(1);
    expect((await limits.hold({ open: "nightly" })).ok).toBe(true);
  });

  it("hears at once of what others have ended meanwhile", async () => {
    const { store, limits, correct } = openFullStore();
    const held = await limits.hold({ open: "nightly" });
    await correct("bob", 10);
    store.network = Network.FAILS;
    if (held.ok) await held.end();
    store.network = Network.UP;
    void (await limits.take({ api: "eve" })).ok;
    await pass(10);
    const other = defineLimits({ open: concurrency(1) }, { store: store.forOtherProcess() });
    expect((await other.hold({ open: "nightly" })).ok).toBe(true);
  });

  it("is spared after two minutes, since by then every place has ended", async () => {
    const { refused, correct, passWithTraffic } = openFullStore();
    await correct("bob", 10);
    await passWithTraffic(125);
    const tried = refused.length;
    await passWithTraffic(60);
    expect(refused).toHaveLength(tried);
  });
});

describe("an answer that comes after its deadline", () => {
  it("never leaves a charge at its estimate, however soon after the deadline it comes", async () => {
    const lefts: (number | undefined)[] = [];
    for (let microtasks = 0; microtasks <= 20; microtasks++) {
      const store = new BreakableStore();
      const check: Store["check"] = async (asked, { signal }) => {
        const answer = await BreakableStore.prototype.check.call(store, asked);
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        for (let i = 0; i < microtasks; i++) await undefined;
        return answer;
      };
      Object.assign(store, { check });
      const limits = defineLimits(
        { tokens: rate(100, { hours: 1 }, { counts: "tokens" }) },
        { store, log: () => undefined },
      );
      const work = async (held: { setCost(real: { tokens: number }): void }) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        held.setCost({ tokens: 1 });
      };
      const asked = follow(limits.run({ tokens: "ada" }, work, { cost: { tokens: 5 } }));
      await pass(1000);
      expect(asked.answer?.ok).toBe(true);
      const states = follow(limits.inspect({ tokens: "ada" }));
      await pass(1);
      lefts.push(states.answer?.tokens?.left);
    }
    // One that comes before this process has let the work in is given back, and the work counts here alone.
    expect(new Set(lefts)).toEqual(new Set([100, 99]));
  });

  it("is corrected with the last real cost, when the next one comes while the store still writes the one before", async () => {
    const store = new BreakableStore();
    const allowed = { tokens: rate(100, { hours: 1 }, { counts: "tokens" }) };
    const open = (seenBy: Store) => defineLimits(allowed, { store: seenBy, log: () => undefined });
    store.arrivesAfterMs = { check: 600, finish: 200 };
    const asked = follow(open(store).hold({ tokens: "ada" }, { cost: { tokens: 5 } }));
    await pass(600);
    if (!asked.answer?.ok) throw new Error("It has to be let in");
    void asked.answer.end();
    asked.answer.setCost({ tokens: 90 });
    await pass(100);
    asked.answer.setCost({ tokens: 1 });
    await pass(1000);
    const other = open(store.forOtherProcess());
    expect(await other.inspect({ tokens: "ada" })).toMatchObject({ tokens: { left: 99 } });
  });

  it("changes nothing for its caller, and what it has counted is given back", async () => {
    const { store, limits } = openLimits(StoreDown.REFUSE);
    store.answersAfterMs = 700;
    const asked = follow(limits.hold({ perUser: "ada", open: "ada" }));
    await pass(501);
    expect(asked.answer).toMatchObject({ ok: false, reason: "STORE_DOWN" });
    store.answersAfterMs = 0;
    await pass(10 * SECOND);
    expect(await limits.inspect({ perUser: "ada", open: "ada" })).toMatchObject({
      perUser: { left: 3 },
      open: { left: 3 },
    });
  });

  it("gives back all that it took as soon as it comes, also while the store is left alone", async () => {
    const { store, limits, createProcess, decisions } = openLimits(StoreDown.REFUSE);
    const other = createProcess();
    const who = { perUser: "ada", open: "ada" };
    store.answersAfterMs = 700;
    const asked = follow(limits.hold(who));
    for (let i = 0; i < 5; i++) void follow(limits.hold({ perUser: `somebody ${i}` }));
    await pass(501);
    expect(asked.answer).toMatchObject({ ok: false, reason: "STORE_DOWN" });
    store.answersAfterMs = 0;
    expect(await other.inspect(who)).toMatchObject({ perUser: { left: 2 }, open: { left: 2 } });
    await pass(210);
    expect(await other.inspect(who)).toMatchObject({ perUser: { left: 3 }, open: { left: 3 } });
    // Giving back says nothing about whether the store is well again, so it is still left alone.
    const checks = store.checks.length;
    void (await limits.take({ perUser: "ada" })).ok;
    expect(store.checks).toHaveLength(checks);
    expect(decisions.at(-1)?.reason).toBe("STORE_DOWN");
  });

  it("gives nothing back for a refusal, also when a store answers a mark with it", async () => {
    const { store, limits, createProcess } = openLimits(StoreDown.REFUSE);
    const check = store.check.bind(store);
    let lastMark = "";
    store.check = async (asked) => {
      const answer = await check(asked);
      if (answer.admitted) lastMark = answer.limits[0]?.mark ?? "";
      return { ...answer, limits: answer.limits.map((limit) => ({ ...limit, mark: lastMark })) };
    };
    for (let i = 0; i < 3; i++) expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
    store.answersAfterMs = 700;
    const asked = follow(limits.take({ perUser: "ada" }));
    await pass(501);
    expect(asked.answer).toMatchObject({ ok: false, reason: "STORE_DOWN" });
    store.answersAfterMs = 0;
    await pass(210);
    expect((await createProcess().inspect({ perUser: "ada" })).perUser?.left).toBe(0);
  });

  it("gives back what it took when the caller has left meanwhile", async () => {
    const { store, limits, createProcess } = openLimits();
    const who = { perUser: "ada", open: "ada" };
    store.answersAfterMs = 700;
    const caller = new AbortController();
    const asked = follow(limits.hold(who, { signal: caller.signal }));
    await pass(100);
    caller.abort();
    await pass(401);
    store.answersAfterMs = 0;
    await pass(210);
    expect(asked.answer).toMatchObject({ ok: false, reason: "CALLER_LEFT" });
    const left = await createProcess().inspect(who);
    expect(left).toMatchObject({ perUser: { left: 3 }, open: { left: 3 } });
  });

  it("makes room at once for whoever waits", async () => {
    const store = new BreakableStore();
    const overLimit = { waitUpTo: { seconds: 5 } };
    const calls = rate(1, { seconds: 4 }, { whenStoreDown: StoreDown.REFUSE, overLimit });
    const limits = defineLimits({ calls }, { store, log: () => undefined });
    store.answersAfterMs = 700;
    void follow(limits.take({ calls: "ada" }));
    await pass(501);
    store.answersAfterMs = 0;
    const waits = follow(limits.take({ calls: "ada" }));
    await pass(210);
    expect(waits.answer?.ok).toBe(true);
  });

  it("leaves alone what is kept for the store of others", async () => {
    const { store, limits, createProcess, repairStore } = openLimits(StoreDown.REFUSE);
    store.network = Network.LOSES_ANSWERS;
    void follow(limits.hold({ open: "ada" }));
    await pass(1);
    store.network = Network.UP;
    store.answersAfterMs = 700;
    for (let i = 0; i < 5; i++) void follow(limits.hold({ open: "bob" }));
    await pass(501);
    store.answersAfterMs = 0;
    await pass(210);
    await repairStore();
    const other = createProcess();
    expect((await other.inspect({ open: "ada" })).open?.left).toBe(3);
    expect((await other.inspect({ open: "bob" })).open?.left).toBe(3);
  });

  it("ends the place of work that this process let in, and that has ended before it came", async () => {
    const { store, limits, createProcess } = openLimits();
    const other = createProcess();
    store.answersAfterMs = 700;
    const asked = Array.from({ length: 6 }, (_, i) => follow(limits.hold({ open: `${i}` })));
    await pass(501);
    store.answersAfterMs = 0;
    const [first, second] = asked.map(({ answer }) => answer);
    if (first?.ok) void first.end();
    await pass(210);
    expect((await other.inspect({ open: "0" })).open?.left).toBe(3);
    expect((await other.inspect({ open: "1" })).open?.left).toBe(2);
    const ends = store.calls.filter((call) => call === "finish").length;
    if (second?.ok) void second.end();
    await pass(10 * SECOND);
    expect((await other.inspect({ open: "1" })).open?.left).toBe(3);
    expect(store.calls.filter((call) => call === "finish")).toHaveLength(ends + 1);
  });

  describe("whose check reached the store only after its end, as over several connections", () => {
    /** One check that arrives 700 ms after it was sent, and what others find then. */
    async function checkLate(
      meanwhile: (opened: ReturnType<typeof openLimits>) => Promise<unknown>,
      whenStoreDown?: StoreDown,
    ) {
      const opened = openLimits(whenStoreDown);
      const { store, createProcess } = opened;
      store.arrivesAfterMs = { check: 700 };
      const isOver = meanwhile(opened);
      await pass(100);
      store.arrivesAfterMs = {};
      await pass(650);
      await isOver;
      const { open, signIns } = await createProcess().inspect({ open: "ada", signIns: "ada" });
      return { open: open?.left, signIns: signIns?.left };
    }
    const who = { open: "ada", signIns: "ada" };

    it.each([
      { failed: false, signIns: 3 },
      { failed: true, signIns: 2 },
    ])("ends the place of work that is over, with failed: $failed", async ({ failed, signIns }) => {
      const left = await checkLate(async ({ limits }) => {
        const held = await limits.hold(who);
        if (held.ok) await held.end({ failed });
      });
      expect(left).toEqual({ open: 3, signIns });
    });

    it("ends the place of a request that was refused meanwhile", async () => {
      const left = await checkLate(async ({ limits }) => {
        expect(await limits.hold(who)).toMatchObject({ ok: false, reason: "STORE_DOWN" });
        // The store answers somebody else, and hears of the end with that.
        void (await limits.take({ perUser: "bob" })).ok;
      }, StoreDown.REFUSE);
      expect(left).toEqual({ open: 3, signIns: 3 });
    });

    it("ends the place of a caller who has left", async () => {
      const caller = new AbortController();
      const left = await checkLate(async ({ limits }) => {
        const asked = limits.hold(who, { signal: caller.signal });
        await pass(50);
        caller.abort();
        void (await asked).ok;
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The store answers somebody else, and hears of the end with that.
        void (await limits.take({ perUser: "bob" })).ok;
      });
      expect(left).toEqual({ open: 3, signIns: 3 });
    });

    it("ends the place of work that let it go early, and leaves the work alone", async () => {
      const left = await checkLate(async ({ limits }) => {
        const { signal } = new AbortController();
        const held = await adapterOf(limits).hold(who, { signal, route: "GET /" });
        if (held.ok) await held.letGo();
        expect(held).toMatchObject({ ok: true, signal: { aborted: false } });
      });
      expect(left).toEqual({ open: 3, signIns: 3 });
    });

    it("ends only the place at a limit that let everybody through meanwhile, while the work runs", async () => {
      const store = new BreakableStore();
      const { ALLOW } = StoreDown;
      const allowed = {
        perUser: rate(3, { hours: 1 }, { whenStoreDown: ALLOW }),
        open: concurrency(3),
        signIns: failures(3, { hours: 1 }, { whenStoreDown: ALLOW }),
      };
      const limits = defineLimits(allowed, { store, log: () => undefined });
      store.arrivesAfterMs = { check: 700 };
      const asked = follow(limits.hold({ perUser: "ada", ...who }));
      await pass(501);
      expect(asked.answer?.ok).toBe(true);
      store.arrivesAfterMs = {};
      void (await limits.take({ perUser: "bob" })).ok;
      await pass(250);
      const other = defineLimits(allowed, { store: store.forOtherProcess() });
      expect(await other.inspect({ perUser: "ada", ...who })).toMatchObject({
        perUser: { left: 2 },
        open: { left: 2 },
        signIns: { left: 3 },
      });
    });

    it("ends the place also when the store has done that end already and knows it again", async () => {
      const left = await checkLate(async ({ store, limits }) => {
        const held = await limits.hold(who);
        store.network = Network.LOSES_ANSWERS;
        if (held.ok) void held.end({ failed: true });
        await pass(1);
        store.network = Network.UP;
      });
      expect(left).toEqual({ open: 3, signIns: 2 });
    });

    it("lets in at once whoever waits for that place", async () => {
      const store = new BreakableStore();
      const open = concurrency(1, { overLimit: { waitUpTo: { seconds: 5 } } });
      const limits = defineLimits({ open }, { store, log: () => undefined });
      store.arrivesAfterMs = { check: 600 };
      store.answersAfterMs = 100;
      const first = follow(limits.hold({ open: "ada" }));
      await pass(501);
      store.arrivesAfterMs = {};
      store.answersAfterMs = 0;
      if (first.answer?.ok) await first.answer.end();
      await pass(100);
      const second = follow(limits.hold({ open: "ada" }));
      await pass(90);
      expect(second.answer).toBeUndefined();
      await pass(20);
      expect(second.answer?.ok).toBe(true);
    });

    it.each([
      { breaks: false, freeAfterMs: 0 },
      { breaks: true, freeAfterMs: 10 * SECOND },
    ])(
      "ends the place also when it was repeated before the check came, whose connection breaks: $breaks",
      async ({ breaks, freeAfterMs }) => {
        const { store, limits, createProcess } = openLimits();
        void (await limits.take({ perUser: "bob" })).ok;
        await pass(9.4 * SECOND);
        if (breaks) store.check = arriveLateAndBreak(store.check.bind(store), 700);
        store.arrivesAfterMs = breaks ? {} : { check: 700 };
        const [held] = await Promise.all([limits.hold(who), pass(501)]);
        store.arrivesAfterMs = {};
        if (held.ok) await held.end({ failed: true });
        // The upkeep at 10 seconds repeats it, and 100 ms after that the check arrives.
        await pass(200 + freeAfterMs);
        const seen = await createProcess().inspect(who);
        expect(seen).toMatchObject({ open: { left: 3 }, signIns: { left: 2 } });
      },
    );

    it("tells an end once when the check comes before it", async () => {
      const { store, limits } = openLimits();
      store.answersAfterMs = 700;
      const caller = new AbortController();
      void follow(limits.hold(who, { signal: caller.signal }));
      await pass(100);
      caller.abort();
      await pass(500);
      store.answersAfterMs = 0;
      await pass(20 * SECOND);
      expect(store.calls.filter((call) => call === "finish")).toHaveLength(1);
    });
  });

  it("ends the place within ten seconds when the store gives a call up at its deadline, and it arrives all the same", async () => {
    const { store, limits, createProcess } = openLimits();
    const who = { open: "ada", signIns: "ada" };
    const check = store.check.bind(store);
    // As with `fetch`, which rejects as soon as its signal is aborted.
    store.check = async (asked) => {
      store.check = check;
      setTimeout(() => void check(asked), 700);
      await new Promise((resolve) => setTimeout(resolve, 499));
      throw new Error("The operation was aborted");
    };
    const held = follow(limits.hold(who));
    await pass(500);
    if (held.answer?.ok) await held.answer.end({ failed: false });
    await pass(11 * SECOND);
    const seen = await createProcess().inspect(who);
    expect(seen).toMatchObject({ open: { left: 3 }, signIns: { left: 3 } });
  });

  describe("whose renewal reached the store only after its end", () => {
    const who = { open: "ada", signIns: "ada" };

    it("ends the place that the store had counted", async () => {
      const { store, limits, createProcess } = openLimits();
      const held = await limits.hold(who);
      store.arrivesAfterMs = { renew: 700 };
      await pass(10 * SECOND + 501);
      store.arrivesAfterMs = {};
      if (held.ok) await held.end({ failed: false });
      const other = createProcess();
      expect(await other.inspect(who)).toMatchObject({ open: { left: 3 }, signIns: { left: 3 } });
      await pass(300);
      expect(await other.inspect(who)).toMatchObject({ open: { left: 3 }, signIns: { left: 3 } });
    });

    it("ends the place within ten seconds when the connection of the renewal has broken since", async () => {
      const { store, limits, createProcess } = openLimits();
      const held = await limits.hold(who);
      store.renew = arriveLateAndBreak(store.renew.bind(store), 700);
      await pass(10 * SECOND + 501);
      if (held.ok) await held.end({ failed: false });
      await pass(10 * SECOND);
      expect(await createProcess().inspect(who)).toMatchObject({ open: { left: 3 } });
    });

    it("ends the place when a second renewal of the same work was quicker", async () => {
      const { store, limits, createProcess } = openLimits();
      const ask = async (name: string) => void (await limits.take({ perUser: name })).ok;
      store.network = Network.FAILS;
      const held = await limits.hold(who);
      store.network = Network.UP;
      store.arrivesAfterMs = { renew: 400 };
      // With each answer after a failure the store learns of the open work.
      await ask("bob");
      store.arrivesAfterMs = {};
      store.network = Network.FAILS;
      await ask("eve");
      store.network = Network.UP;
      await ask("dan");
      const ended = held.ok ? held.end({ failed: false }) : undefined;
      await pass(410);
      await ended;
      expect(store.calls.filter((call) => call === "renew")).toHaveLength(2);
      const seen = await createProcess().inspect(who);
      expect(seen).toMatchObject({ open: { left: 3 }, signIns: { left: 3 } });
    });

    it("ends the place that the store was to learn after an outage, and counts one failure", async () => {
      const { store, limits, createProcess, breakStore, repairStore } = openLimits();
      await breakStore();
      const held = await limits.hold(who);
      store.arrivesAfterMs = { renew: 700 };
      await repairStore();
      await pass(500);
      store.arrivesAfterMs = {};
      if (held.ok) await held.end({ failed: true });
      await pass(300);
      const seen = await createProcess().inspect(who);
      expect(seen).toMatchObject({ open: { left: 3 }, signIns: { left: 2 } });
    });
  });

  it("still counts where this process has let the request in", async () => {
    const { store, limits } = openLimits();
    store.answersAfterMs = 700;
    const asked = follow(limits.take({ perUser: "ada" }));
    await pass(501);
    expect(asked.answer?.ok).toBe(true);
    store.answersAfterMs = 0;
    await pass(10 * SECOND);
    expect((await limits.inspect({ perUser: "ada" })).perUser?.left).toBe(2);
  });

  it("leaves one place for work that this process let in, and it ends with the work", async () => {
    const { store, limits } = openLimits();
    store.network = Network.LOSES_ANSWERS;
    const asked = follow(limits.hold({ open: "ada" }));
    await pass(501);
    store.network = Network.UP;
    await pass(10 * SECOND);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(2);
    if (asked.answer?.ok) await asked.answer.end();
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(3);
  });
});

it("ends a place that the store took without an answer, and that this process refused", async () => {
  const { store, limits, createProcess } = openLimits({ countInProcess: 1 });
  store.network = Network.LOSES_ANSWERS;
  const asked = [1, 2].map(() => follow(limits.hold({ open: "ada" })));
  await pass(501);
  expect(asked.map(({ answer }) => answer?.ok)).toEqual([true, false]);
  store.network = Network.UP;
  await pass(10 * SECOND);
  expect((await createProcess().inspect({ open: "ada" })).open?.left).toBe(2);
});

it("doesn't blame the store when the process itself stood still", async () => {
  const { store, limits, codes } = openLimits();
  store.answersAfterMs = 550;
  const asked = follow(limits.take({ perUser: "ada" }));
  await pass(1);
  // The timer of the deadline is 100 ms late, as after a long piece of work.
  const { now } = performance;
  performance.now = () => now.call(performance) + 100;
  await pass(560);
  performance.now = now;
  expect(asked.answer).toMatchObject({ ok: true, limits: { perUser: { left: 2 } } });
  expect(codes()).toEqual([]);
});

describe("a store that answers", () => {
  const full = { room: false, charged: false, left: 0, waitMs: 1000, fullAgainMs: 1000, mark: "" };

  it.each([
    undefined,
    {},
    { admitted: true },
    { admitted: "yes", limits: [{ ...full, room: true, charged: true }] },
    { admitted: true, limits: [] },
    { admitted: false, limits: [null] },
    { admitted: false, limits: [{ ...full, room: 0 }] },
    { admitted: false, limits: [{ ...full, room: true }] },
    { admitted: false, limits: [{ ...full, charged: undefined }] },
    { admitted: false, limits: [{ ...full, left: "0" }] },
    { admitted: false, limits: [{ ...full, waitMs: "1000" }] },
    { admitted: false, limits: [{ ...full, fullAgainMs: null }] },
    { admitted: false, limits: [{ ...full, mark: undefined }] },
    { admitted: false, limits: [{ ...full, left: -5 }] },
    { admitted: false, limits: [{ ...full, left: 1.5 }] },
    { admitted: false, limits: [{ ...full, waitMs: -5 }] },
    { admitted: false, limits: [{ ...full, fullAgainMs: -5 }] },
    { admitted: true, limits: [full] },
  ])("%j to a request is taken for one that fails", async (nonsense) => {
    const store = new BreakableStore();
    store.check = async () => nonsense as never;
    const codes: string[] = [];
    const limits = defineLimits(
      { perUser: rate(1, { minutes: 1 }) },
      { store: store as Store, log: ({ code }) => void codes.push(code) },
    );
    const asked = [
      follow(limits.take({ perUser: "ada" })),
      follow(limits.take({ perUser: "ada" })),
    ];
    await pass(0);
    expect(asked.map(({ answer }) => answer?.ok)).toEqual([true, false]);
    // By then it is left alone, and asked twice in the background whether it is back.
    for (let i = 0; i < 25; i++) {
      void (await limits.take({ perUser: `somebody ${i}` })).ok;
      await pass(500);
    }
    expect(codes).toEqual(["STORE_DOWN"]);
  });

  it.each([
    [undefined],
    [[]],
    [[full]],
    [[full, null]],
    [[full, { ...full, waitMs: "soon" }]],
    [[full, { ...full, lookAgainMs: "soon" }]],
  ])("%j to a look doesn't stop those who wait", async (nonsense) => {
    const store = new BreakableStore();
    const wait = { overLimit: { waitUpTo: { seconds: 20 } } };
    const limits = defineLimits(
      { open: concurrency(1, wait), perUser: rate(1, { minutes: 1 }) },
      { store, log: () => undefined },
    );
    const first = await limits.hold({ open: "ada" });
    const second = follow(limits.hold({ open: "ada" }));
    store.inspect = async () => nonsense as never;
    await expect(limits.inspect({ open: "ada", perUser: "ada" })).rejects.toMatchObject({
      name: "StoreDownError",
      cause: { message: expect.stringContaining("one entry for each limit") },
    });
    await pass(2 * SECOND);
    if (first.ok) await first.end();
    await pass(SECOND);
    expect(second.answer?.ok).toBe(true);
  });

  it.each([
    [undefined, "finish"],
    [[], "finish"],
    [undefined, "renew"],
    [[1], "renew"],
  ] as const)("%j to `%s` is taken for one that fails", async (nonsense, call) => {
    const store = new BreakableStore();
    store[call] = async () => nonsense as never;
    const codes: string[] = [];
    const log = ({ code }: Notice) => void codes.push(code);
    const limits = defineLimits({ open: concurrency(1) }, { store, log });
    const work = await limits.hold({ open: "ada" });
    await pass(10 * SECOND);
    if (work.ok) await work.end();
    expect(codes).toContain("STORE_DOWN");
  });
});

describe("a store for one process that an app has written", () => {
  /** Such as one that keeps its counts in a file. */
  function openFile(isBroken: () => boolean) {
    const inner = memory();
    const store: Store = {
      name: "File",
      check: async (check, call) => {
        if (isBroken()) throw new Error("The disk is full");
        return inner.check(check, call);
      },
      finish: (finish, call) => inner.finish(finish, call),
      renew: (renew, call) => inner.renew(renew, call),
      pause: (pause, call) => inner.pause(pause, call),
      inspect: (limits, call) => inner.inspect(limits, call),
      reset: (reset, call) => inner.reset(reset, call),
    };
    const codes: string[] = [];
    const log = ({ code }: Notice) => void codes.push(code);
    const limits = defineLimits({ perUser: rate(2, { minutes: 1 }) }, { store, log });
    return { limits, codes };
  }

  it("can fail like any other, and then its process counts in memory", async () => {
    let isBroken = false;
    const { limits, codes } = openFile(() => isBroken);
    expect(await limits.take({ perUser: "ada" })).toMatchObject({
      ok: true,
      limits: { perUser: { left: 1 } },
    });
    isBroken = true;
    const asked = Array.from({ length: 3 }, () => follow(limits.take({ perUser: "ada" })));
    await pass(0);
    expect(asked.map(({ answer }) => answer?.ok)).toEqual([true, true, false]);
    expect(codes).toEqual(["STORE_DOWN"]);
    expect(limits.explain()).toContain("counted in File, a request waits at most 500 ms");
  });

  it.each([
    { part: { keptIn: { client: {}, name: "a" } }, message: "`keptIn` is" },
    { part: { keptIn: () => undefined }, message: "`keptIn` answers" },
    { part: { keptIn: () => ({ client: {} }) }, message: "`keptIn` answers" },
    { part: { keptIn: () => ({ client: "redis://a", name: "a" }) }, message: "`keptIn` answers" },
    { part: { deadline: 500 }, message: "The `deadline` is 500. Write it with its unit" },
    { part: { onNotice: "yes" }, message: '`onNotice` is "yes"' },
    { part: { findNotices: "yes" }, message: '`findNotices` is "yes"' },
  ])("is told what is wrong with $part", ({ part, message }) => {
    const store = Object.assign(new BreakableStore(), part) as unknown as Store;
    const define = () => defineLimits({ open: concurrency(1) }, { store });
    expect(define).toThrow(LimitError);
    expect(define).toThrow(message);
  });

  it.each(["finish", "renew", "pause", "inspect", "reset"])(
    "can't be used without `%s`",
    (call) => {
      const store = Object.assign(new BreakableStore(), { [call]: undefined });
      expect(() =>
        defineLimits({ open: concurrency(1) }, { store: store as unknown as Store }),
      ).toThrow(`no \`${call}\``);
    },
  );
});

it("gives the last place to whoever is still there when all answers are lost at once", async () => {
  const { store, limits } = openLimits({ countInProcess: 1 });
  store.network = Network.FAILS;
  const who = { perUser: "ada" };
  const leaves = new AbortController();
  const about = () => ({ route: () => "GET /", hasLeft: () => true });
  const byFramework = async () => (await adapterOf(limits).ask(who, about)).answer;
  const left = [follow(limits.take(who, { signal: leaves.signal })), follow(byFramework())];
  const stays = follow(limits.take(who));
  leaves.abort();
  await pass(0);
  for (const { answer } of left) expect(answer).toMatchObject({ reason: "CALLER_LEFT" });
  expect(stays.answer?.ok).toBe(true);
});

function circle(): Error {
  const [first, second] = [new Error("lost"), new Error("lost")];
  first.cause = second;
  second.cause = first;
  return first;
}

it.each([
  {
    what: "why, where only the innermost cause says so",
    error: new Error("fetch failed", {
      cause: new Error("closed", { cause: new Error("connect ECONNREFUSED 10.0.0.5:6379") }),
    }),
    says: "fetch failed: connect ECONNREFUSED 10.0.0.5:6379",
  },
  {
    what: "nothing twice",
    error: new Error("no database (closed)", { cause: new Error("closed") }),
    says: "no database (closed)",
  },
  {
    what: "nothing of a cause that is no error",
    error: new Error("fetch failed", { cause: { password: "secret" } }),
    says: "fetch failed",
  },
  { what: "one line, also when causes go in a circle", error: circle(), says: "lost" },
  {
    what: "at least the error when its cause can't be read",
    error: Object.defineProperty(new Error("lost"), "cause", {
      get: () => {
        throw new Error("The connection is gone already");
      },
    }),
    says: "lost",
  },
])("writes $what when the store fails", async ({ error, says }) => {
  const { store, limits, notices } = openLimits();
  store.check = () => Promise.reject(error);
  void (await limits.take({ perUser: "ada" })).ok;
  expect(notices.map(({ message }) => message.endsWith(`: ${says}`))).toEqual([true]);
});

it.each(["hunter2", "p@ss", "ab/cd", "from-a-file\n"])(
  "writes no password of an address that `fetch` repeats, such as %j",
  async (password) => {
    const writtenFor = async (error: unknown) => {
      const { store, limits, notices } = openLimits();
      store.check = () => Promise.reject(error);
      void (await limits.take({ perUser: "ada" })).ok;
      return notices.map(({ message }) => message).join("\n");
    };
    const address = `https://me:${password}@127.0.0.1:9/x`;
    const thrown = await fetch(address).catch((error: unknown) => error);
    expect(await writtenFor(thrown)).toContain(" https://***@127.0.0.1:9/x");
    const asCause = new NoConnection("No connection", { cause: thrown });
    expect(await writtenFor(asCause)).toContain("No connection: ");
    expect(await writtenFor(asCause)).not.toContain(password.trim());
  },
);

it("writes no part of a password where the message of an error is cut", async () => {
  const { store, limits, notices } = openLimits();
  const message = `${"a word ".repeat(140)}https://me:${"secret".repeat(100)}@127.0.0.1:9/x`;
  store.check = () => Promise.reject(new Error(message));
  void (await limits.take({ perUser: "ada" })).ok;
  expect(notices.map((notice) => notice.message)).toEqual([
    expect.stringMatching(/word https:\/\/\*\*\*@/),
  ]);
});

it("writes that the store fails also when nobody can read what its error says", async () => {
  const { store, limits, notices } = openLimits();
  const unreadable = Object.defineProperty(new Error(), "message", {
    get: () => {
      throw new Error("The connection is gone already");
    },
  });
  store.check = () => Promise.reject(unreadable);
  expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
  expect(notices).toMatchObject([
    { code: "STORE_DOWN", message: expect.stringMatching(/: an error that can't be read$/) },
  ]);
});

it("rejects when something goes wrong that no rule foresees, so nobody waits for ever", async () => {
  // As when a test of an app takes the place of one function of the memory store.
  const store = Object.assign(memory(), { check: () => Promise.reject(new Error("not foreseen")) });
  const limits = defineLimits({ perUser: rate(1, { minutes: 1 }) }, { store });
  await expect(limits.take({ perUser: "ada" })).rejects.toThrow("not foreseen");
});

it("takes the answer of a store that gives it at once, without a promise", async () => {
  const answer = { room: true, charged: true, left: 4, waitMs: 0, fullAgainMs: 1000, mark: "" };
  const store = Object.assign(new BreakableStore(), {
    check: () => ({ admitted: true, limits: [answer] }) as never,
  });
  const limits = defineLimits({ perUser: rate(5, { minutes: 1 }) }, { store });
  expect(await limits.take({ perUser: "ada" })).toMatchObject({ limits: { perUser: { left: 4 } } });
});

it("takes a store that throws at once for one that fails", async () => {
  const { store, limits, codes } = openLimits();
  store.check = () => {
    throw new Error("The disk is full");
  };
  expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
  expect(codes()).toEqual(["STORE_DOWN"]);
});

it("tells the call of a store when nobody waits for its answer any more", async () => {
  const store = new BreakableStore();
  const { check } = store;
  let signal: { readonly aborted: boolean } | undefined;
  store.check = (asked, call?: { readonly signal: AbortSignal }) => {
    signal = call?.signal;
    return check.call(store, asked);
  };
  store.network = Network.HANGS;
  const limits = defineLimits({ open: concurrency(1) }, { store, log: () => undefined });
  const asked = follow(limits.hold({ open: "ada" }));
  await pass(store.deadlineMs - 1);
  expect(signal?.aborted).toBe(false);
  await pass(2);
  expect([asked.answer?.ok, signal?.aborted]).toEqual([true, true]);
});

it("gives a store no more than three times a little more when the process stands still again and again", async () => {
  const { store, limits } = openLimits();
  store.network = Network.HANGS;
  const asked = follow(limits.take({ perUser: "ada" }));
  const { now } = performance;
  let late = 0;
  performance.now = () => now.call(performance) + late;
  for (let i = 0; i < 20; i++) {
    late += 100;
    await pass(100);
  }
  performance.now = now;
  expect(asked.answer?.ok).toBe(true);
});

it.each([
  [50, 0],
  [2500, 2],
])(
  "remembers no refusal that was under way for %i ms when something was given back, and then %i times to others",
  async (underWayMs, timesToOthers) => {
    const store = Object.assign(new BreakableStore(), { deadline: { seconds: 5 } });
    const limits = defineLimits({ perUser: rate(1, { minutes: 15 }) }, { store });
    void (await limits.take({ perUser: "ada" })).ok;
    store.answersAfterMs = underWayMs;
    const refused = follow(limits.take({ perUser: "ada" }));
    await pass(10);
    store.answersAfterMs = 0;
    await limits.reset({ perUser: "ada" });
    for (let i = 0; i < timesToOthers; i++) {
      await pass(1100);
      await limits.reset({ perUser: "bob" });
    }
    await pass(underWayMs - 10 - timesToOthers * 1100);
    expect(refused.answer?.ok).toBe(false);
    expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
  },
);

it("forgets all refusals when there are more than 10,000, so a crowd that is refused can't fill the memory", async () => {
  const store = new BreakableStore();
  const full = {
    room: false,
    charged: false,
    left: 0,
    waitMs: MINUTE,
    fullAgainMs: MINUTE,
    mark: "",
  };
  let asked = 0;
  store.check = async () => {
    asked++;
    return { admitted: false, limits: [full] };
  };
  const limits = defineLimits({ perUser: rate(1, { minutes: 1 }) }, { store });
  const isKnown = async (caller: number) => {
    const before = asked;
    void (await limits.take({ perUser: caller })).ok;
    return asked === before;
  };
  for (let i = 0; i < 10_000; i++) await isKnown(i);
  expect([await isKnown(0), await isKnown(9999)]).toEqual([true, true]);
  await isKnown(10_000);
  expect([await isKnown(10_000), await isKnown(0), await isKnown(9999)]).toEqual([
    true,
    false,
    false,
  ]);
});

it("remembers for a second at most that a caller is far over a plain rate, and only for the same size", async () => {
  const store = new BreakableStore();
  const limits = defineLimits({ perUser: rate({ free: 2, paid: 3 }, { minutes: 1 }) }, { store });
  const take = (plan: "free" | "paid") => limits.take({ perUser: { id: "ada", plan } });
  for (let i = 0; i < 3; i++) void (await take("free")).ok;
  const sent = store.calls.length;
  for (let i = 0; i < 1000; i++) expect((await take("free")).ok).toBe(false);
  await pass(400);
  expect(await take("free")).toMatchObject({
    retryAfterMs: expect.closeTo(MINUTE - 400, -1),
    limits: { perUser: { size: 2, left: 0, fullAgainMs: expect.closeTo(MINUTE - 400, -1) } },
  });
  expect(store.calls).toHaveLength(sent);
  expect((await take("paid")).ok).toBe(true);
  await limits.reset({ perUser: { id: "ada", plan: "free" } });
  await pass(1);
  expect((await take("free")).ok).toBe(true);
  for (let i = 0; i < 2; i++) void (await take("free")).ok;
  await pass(SECOND);
  const again = store.calls.length;
  expect(await take("free")).toMatchObject({
    ok: false,
    retryAfterMs: expect.closeTo(59 * SECOND, -2),
  });
  expect(store.calls).toHaveLength(again + 1);
});

it("names the longest wait of all limits that it remembers as full", async () => {
  const store = new BreakableStore();
  const limits = defineLimits(
    { slow: rate(1, { minutes: 2 }), quick: rate(1, { minutes: 1 }) },
    { store },
  );
  for (let i = 0; i < 2; i++) void (await limits.take({ slow: "ada", quick: skip })).ok;
  for (let i = 0; i < 2; i++) void (await limits.take({ slow: skip, quick: "ada" })).ok;
  const sent = store.calls.length;
  expect(await limits.take({ slow: "ada", quick: "ada" })).toMatchObject({
    limit: "slow",
    retryAfterMs: expect.closeTo(2 * MINUTE, -1),
  });
  expect(store.calls).toHaveLength(sent);
});
