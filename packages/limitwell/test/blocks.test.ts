import { describe, expect, it } from "vitest";
import { defineLimits, failures, OverLimit, Override, rate, StoreDown } from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { countAllowed, openProcesses } from "./processes.ts";

moveTimeByHand();

const quiet = { log: () => undefined };
const minute = { minutes: 1 };
const block = { for: { minutes: 10 }, upTo: { minutes: 30 } };

describe("a block", () => {
  it("begins with the first request over a rate, says when it ends, and is longer the next time", async () => {
    const limits = defineLimits({ api: rate(2, minute, { block }) }, quiet);
    const take = () => limits.take({ api: "ada" });
    for (const minutes of [10, 20, 30, 30]) {
      expect(await countAllowed(2, take)).toBe(2);
      const refused = await take();
      expect(refused).toMatchObject({
        ok: false,
        reason: "OVER_LIMIT",
        limit: "api",
        retryAfterMs: minutes * MINUTE + 1,
        limits: { api: { size: 2, left: 0, fullAgainMs: minutes * MINUTE } },
      });
      await pass(minutes * MINUTE - 1);
      expect((await take()).ok).toBe(false);
      await pass(2);
    }
  });

  it("begins once when attempts at the same moment are all wrong, and the right password waits for its end", async () => {
    const limits = defineLimits({ signIns: failures(5, { minutes: 5 }, { block }) }, quiet);
    const signIn = (isRight: boolean) =>
      limits.run(
        { signIns: "ada" },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return isRight;
        },
        { failed: (right) => !right },
      );
    const attempts = Array.from({ length: 50 }, () => follow(signIn(false)));
    await pass(200);
    expect(attempts.filter(({ answer }) => answer?.ok)).toHaveLength(5);
    expect(attempts.filter(({ answer }) => answer?.ok === false)).toHaveLength(45);
    await pass(10 * MINUTE - 200);
    expect(await signIn(true)).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    await pass(200);
    const right = follow(signIn(true));
    await pass(100);
    expect(right.answer?.ok).toBe(true);
  });

  it("is lifted by a reset, which also forgets how often there was one", async () => {
    const limits = defineLimits({ api: rate(1, minute, { block }) }, quiet);
    const take = () => limits.take({ api: "ada" });
    for (let i = 0; i < 2; i++) {
      await countAllowed(1, take);
      expect(await take()).toMatchObject({ retryAfterMs: 10 * MINUTE + 1 });
      expect(await limits.reset({ api: "ada" })).toBe(true);
    }
  });

  it("can't be paused", async () => {
    const limits = defineLimits({ api: rate(1, minute, { block }) }, quiet);
    await expect(limits.pause({ api: "ada" }, { seconds: 1 })).rejects.toThrow(
      `"api" has a block, so it can't be paused`,
    );
  });

  it("costs the store one check a second for a caller who is kept out", async () => {
    const { store, here } = openProcesses({
      api: rate(1, minute, { block }),
      signIns: failures(1, minute, { block }),
    });
    const signIn = () => here.run({ signIns: "ada" }, () => false, { failed: (right) => !right });
    await countAllowed(1, () => here.take({ api: "ada" }));
    await countAllowed(1, signIn);
    // What is known from before something was given back isn't trusted.
    await pass(1);
    const sent = store.calls.length;
    expect(await countAllowed(100, () => here.take({ api: "ada" }))).toBe(0);
    expect(await countAllowed(100, signIn)).toBe(0);
    expect(store.calls).toHaveLength(sent + 2);
  });
});

describe("a limit that only reports", () => {
  it("begins no block by its own setting", async () => {
    const store = new BreakableStore();
    const createWith = (overLimit: OverLimit) =>
      defineLimits(
        {
          api: rate(3, minute, { block, overLimit }),
          signIns: failures(2, minute, { block, overLimit }),
        },
        { store: store.forOtherProcess(), ...quiet },
      );
    const ask = (limits: ReturnType<typeof createWith>) => () =>
      limits.run({ api: "ada", signIns: "ada" }, () => false, { failed: (right) => !right });
    expect(await countAllowed(9, ask(createWith(OverLimit.LOG_ONLY)))).toBe(9);
    await pass(MINUTE);
    expect(await countAllowed(9, ask(createWith(OverLimit.REFUSE)))).toBe(2);
  });

  it("begins none and lets everybody in while the override says so", async () => {
    let override: Override | undefined;
    const limits = defineLimits(
      { api: rate(1, minute, { block }), plans: rate({ free: 1 }, minute, { block }) },
      { override: () => override, ...quiet },
    );
    const take = (id = "ada") => limits.take({ api: id, plans: { id, plan: "free" } });
    expect(await countAllowed(2, take)).toBe(1);
    override = Override.LOG_ONLY;
    expect(await countAllowed(5, take)).toBe(5);
    expect(await countAllowed(5, () => take("bob"))).toBe(5);
    override = undefined;
    // The one before it goes on.
    expect((await take()).ok).toBe(false);
    await pass(MINUTE);
    expect((await take("bob")).ok).toBe(true);
  });

  it("begins none when the override is switched on while an attempt waits", async () => {
    let override: Override | undefined;
    const limits = defineLimits(
      { signIns: failures(1, minute, { block, overLimit: { waitUpTo: { seconds: 5 } } }) },
      { override: () => override, ...quiet },
    );
    const first = await limits.hold({ signIns: "ada" });
    const waits = follow(limits.hold({ signIns: "ada" }));
    await pass(100);
    override = Override.LOG_ONLY;
    if (first.ok) await first.end({ failed: false });
    await pass(1000);
    const second = waits.answer;
    if (!second?.ok) throw new Error("The override lets it in");
    await second.end({ failed: true });
    override = undefined;
    await pass(MINUTE);
    expect((await limits.hold({ signIns: "ada" })).ok).toBe(true);
  });
});

describe("a block while the store is away", () => {
  it.each([
    ["with the number of the limit", StoreDown.COUNT_IN_PROCESS],
    ["with a number of its own", { countInProcess: 7 }],
  ])("goes on as long as this process was told, and then ends: %s", async (_, whenStoreDown) => {
    const { store, here } = openProcesses({ api: rate(2, minute, { block, whenStoreDown }) });
    await countAllowed(3, () => here.take({ api: "ada" }));
    await pass(MINUTE);
    store.network = Network.NO_CONNECTION;
    expect(await here.take({ api: "ada" })).toMatchObject({ ok: false, reason: "OVER_LIMIT" });
    await pass(8 * MINUTE);
    expect(await here.take({ api: "ada" })).toMatchObject({ ok: false, retryAfterMs: MINUTE + 1 });
    await pass(MINUTE);
    expect((await here.take({ api: "ada" })).ok).toBe(true);
  });

  it.each([
    ["twice as long when it comes soon", 0, 20],
    ["a first one again after a while without", 30, 10],
  ])("is followed by one that is %s", async (_, waitsMinutes, lastsMinutes) => {
    const { store, here } = openProcesses({ api: rate(1, minute, { block }) });
    const take = () => here.take({ api: "ada" });
    await countAllowed(2, take);
    store.network = Network.NO_CONNECTION;
    await pass((10 + waitsMinutes) * MINUTE);
    expect(await countAllowed(1, take)).toBe(1);
    expect(await take()).toMatchObject({ retryAfterMs: lastsMinutes * MINUTE + 1 });
  });

  it("ends for whoever waited as long as told, although another answer was slower", async () => {
    const { store, here } = openProcesses({ api: rate(1, minute, { block }) });
    await countAllowed(1, () => here.take({ api: "ada" }));
    const told = await here.take({ api: "ada" });
    if (told.ok || told.retryAfterMs === undefined) throw new Error("It is over the limit");
    await pass(2 * SECOND);
    store.answersAfterMs = 400;
    follow(here.take({ api: "ada" }));
    await pass(400);
    store.network = Network.NO_CONNECTION;
    await pass(told.retryAfterMs - 2 * SECOND - 400);
    expect((await here.take({ api: "ada" })).ok).toBe(true);
  });

  it("goes on although an older answer came after the one that told of it", async () => {
    const { store, here } = openProcesses({ api: rate(1, minute, { block }) });
    store.answersAfterMs = 100;
    const first = follow(here.take({ api: "ada" }));
    await pass(1);
    store.answersAfterMs = 10;
    const second = follow(here.take({ api: "ada" }));
    await pass(200);
    expect([first.answer?.ok, second.answer?.ok]).toEqual([true, false]);
    store.network = Network.NO_CONNECTION;
    await pass(MINUTE);
    expect((await here.take({ api: "ada" })).ok).toBe(false);
  });

  it.each([
    ["before the reset", true],
    ["while the reset was on its way", false],
  ])("isn't brought back by an answer to what was asked %s", async (_, isAskedFirst) => {
    const { store, here } = openProcesses({ api: rate(1, minute, { block }) });
    await countAllowed(2, () => here.take({ api: "ada" }));
    await pass(SECOND + 100);
    store.arrivesAfterMs = { reset: isAskedFirst ? 0 : 100 };
    const reset = () => follow(here.reset({ api: "ada" }));
    if (!isAskedFirst) reset();
    await pass(50);
    store.answersAfterMs = isAskedFirst ? 100 : 0;
    const asked = follow(here.take({ api: "ada" }));
    await pass(1);
    store.answersAfterMs = 0;
    if (isAskedFirst) reset();
    await pass(200);
    expect(asked.answer?.ok).toBe(false);
    store.network = Network.NO_CONNECTION;
    expect((await here.take({ api: "ada" })).ok).toBe(true);
  });

  it("is over when the store said so, after a reset in another process", async () => {
    const { store, here, elsewhere } = openProcesses({ api: rate(1, minute, { block }) });
    await countAllowed(2, () => here.take({ api: "ada" }));
    await elsewhere.reset({ api: "ada" });
    await pass(SECOND);
    expect((await here.take({ api: "ada" })).ok).toBe(true);
    store.network = Network.NO_CONNECTION;
    expect((await here.take({ api: "ada" })).ok).toBe(true);
  });

  it("begins also with a request that was refused because the store stood still, and lasts no longer for it", async () => {
    const { store, here, elsewhere } = openProcesses({
      api: rate(2, { minutes: 1 }, { block, whenStoreDown: StoreDown.REFUSE }),
    });
    store.answersAfterMs = store.deadlineMs + 100;
    const asked = Array.from({ length: 4 }, () => follow(here.take({ api: "ada" })));
    await pass(store.deadlineMs + 2);
    for (const { answer } of asked) expect(answer).toMatchObject({ reason: "STORE_DOWN" });
    store.answersAfterMs = 0;
    await pass(SECOND);
    expect((await elsewhere.take({ api: "ada" })).ok).toBe(false);
    await pass(10 * MINUTE);
    expect((await elsewhere.inspect({ api: "ada" })).api?.left).toBe(2);
  });

  it("keeps out who was over the limit and was told so by this process, although the store's answer came too late", async () => {
    const { store, here, elsewhere } = openProcesses({ api: rate(1, minute, { block }) });
    await countAllowed(1, () => elsewhere.take({ api: "ada" }));
    store.answersAfterMs = store.deadlineMs + 100;
    const asked = follow(here.take({ api: "ada" }));
    await pass(store.deadlineMs + 200);
    expect(asked.answer?.ok).toBe(true);
    store.answersAfterMs = 0;
    await pass(2 * MINUTE);
    expect((await elsewhere.take({ api: "ada" })).ok).toBe(false);
  });

  it("isn't lifted by a caller who leaves while the store is asked, however often", async () => {
    const whenStoreDown = StoreDown.REFUSE;
    const { store, here, elsewhere } = openProcesses({
      api: rate(1, minute, { block, whenStoreDown }),
    });
    await countAllowed(1, () => elsewhere.take({ api: "ada" }));
    store.answersAfterMs = store.deadlineMs + 100;
    for (let i = 0; i < 20; i++) {
      const caller = new AbortController();
      const asked = follow(here.take({ api: "ada" }, { signal: caller.signal }));
      await pass(100);
      caller.abort();
      await pass(200);
      expect(asked.answer).toMatchObject({ ok: false });
    }
    store.answersAfterMs = 0;
    await pass(2 * MINUTE);
    expect((await elsewhere.take({ api: "ada" })).ok).toBe(false);
  });
});
