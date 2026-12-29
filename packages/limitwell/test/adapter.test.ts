import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Adapter, type AdapterOptions, adapterOf } from "../src/adapter.ts";
import {
  Burst,
  concurrency,
  type Decision,
  defineLimits,
  type EndedWork,
  Every,
  everyone,
  failures,
  type HeldOpen,
  type LimitActivity,
  LimitError,
  type LimitsOptions,
  memory,
  type Notice,
  OverLimit,
  Override,
  quota,
  rate,
  type Store,
  skip,
} from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { DAY, follow, HOUR, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the way to it", () => {
  const define = () => defineLimits({ perUser: rate(5, { minutes: 1 }) });

  it("is seen by nobody who writes an app", () => {
    const limits = define();
    expect(Object.keys(limits)).not.toContain("adapter");
    expect(inspect(limits)).not.toMatch(/adapter/i);
  });

  it("leads to one adapter for each set of limits", () => {
    const limits = define();
    expect(adapterOf(limits)).toBe(adapterOf(limits));
    expect(adapterOf(limits)).not.toBe(adapterOf(define()));
  });

  it("is found also by a package that brings its own copy of limitwell", async () => {
    vi.resetModules();
    const copy: typeof import("../src/adapter.ts") = await import("../src/adapter.ts");
    expect(copy.adapterOf).not.toBe(adapterOf);
    const limits = define();
    expect(copy.adapterOf(limits)).toBe(adapterOf(limits));
  });

  it.each([
    { what: "limits before `defineLimits`", given: { perUser: rate(5, { minutes: 1 }) } },
    { what: "a copy of its functions", given: { ...define() } },
    { what: "a text", given: "limits" },
    { what: "nothing", given: undefined },
    { what: "null", given: null },
  ])("isn't there for $what", ({ given }) => {
    const ask = () => adapterOf(given as never);
    expect(ask).toThrow(LimitError);
    expect(ask).toThrow(/^adapterOf\(\) takes what defineLimits\(\) gives, and no copy of it/);
  });
});

function openLimits() {
  const notices: Notice[] = [];
  const store = new BreakableStore();
  const limits = defineLimits(
    {
      perUser: rate(100, { hours: 1 }),
      perAddress: rate(10, { minutes: 1 }, { burst: Burst.WHOLE_LIMIT }),
      watched: rate(1, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
      tokens: rate(50, { minutes: 1 }, { counts: "tokens" }),
      signIns: failures(1, { minutes: 15 }, { overLimit: OverLimit.REFUSE }),
      open: concurrency(1, { overLimit: { waitUpTo: { seconds: 5 } } }),
    },
    { store, log: (notice) => void notices.push(notice) },
  );
  const adapter = adapterOf(limits);
  const hold = (who: Record<string, unknown>, options: Partial<AdapterOptions> = {}) =>
    adapter.hold(who, { signal: new AbortController().signal, route: "GET /orders", ...options });
  return { hold, adapter, inspect: limits.inspect, notices, store };
}

type AskAbout = ReturnType<Parameters<Adapter["ask"]>[1]>;

/** What a framework says about a question for which nothing is held. */
const askAbout =
  (about: Partial<AskAbout> = {}) =>
  (): AskAbout => ({ route: () => "GET /orders", hasLeft: () => false, ...about });

describe("the rate for the headers", () => {
  it("is the one closest to its end, and never one that only watches", async () => {
    const { hold } = openLimits();
    const held = await hold({ perUser: "ada", perAddress: "ip:1", watched: "ada" });
    expect(held.closestRate).toEqual({ name: "perAddress", size: 10, left: 9, fullAgainMs: 6000 });
    // 20 of 50 are nearer to the end than 9 of 10.
    const large = await hold({ perAddress: "ip:2", tokens: "ada" }, { cost: { tokens: 30 } });
    expect(large.closestRate).toMatchObject({ name: "tokens", left: 20 });
    const alone = await hold({ watched: "ada", perUser: "ada", signIns: "ada" });
    expect(alone.closestRate).toMatchObject({ name: "perUser", size: 100, left: 98 });
    expect(alone.closestRate?.fullAgainMs).toBeLessThanOrEqual(HOUR + 1);
    expect(await hold({ watched: "ada" })).not.toHaveProperty("closestRate");
  });

  it("is the one that refused, also when the process remembers the refusal", async () => {
    const { hold } = openLimits();
    for (let i = 0; i < 10; i++) await hold({ perAddress: "ip:1" });
    for (let i = 0; i < 2; i++) {
      const refused = await hold({ perUser: "ada", perAddress: "ip:1" });
      expect(refused).toMatchObject({
        ok: false,
        closestRate: { name: "perAddress", size: 10, left: 0 },
      });
    }
  });

  it.each([[{ perUser: "ada", signIns: "ada" }], [{ signIns: "ada", perUser: "ada" }]])(
    "is absent when something else than a rate refused: %j",
    async (who) => {
      const { hold } = openLimits();
      const attempt = await hold({ signIns: "ada" });
      if (attempt.ok) await attempt.end({ failed: true });
      const refused = await hold(who);
      expect(refused).toMatchObject({ ok: false, limit: "signIns" });
      expect(refused).not.toHaveProperty("closestRate");
    },
  );

  it("is absent while the store is away, since nobody knows then", async () => {
    const { hold, store } = openLimits();
    store.network = Network.NO_CONNECTION;
    const held = await hold({ perUser: "ada" });
    expect(held.ok).toBe(true);
    expect(held).not.toHaveProperty("closestRate");
  });
});

describe("the rate for the headers, beside a limit that everyone shares", () => {
  const open = () =>
    adapterOf(defineLimits({ app: rate(10, { minutes: 1 }), perUser: rate(100, { minutes: 1 }) }));
  const options = () => ({ signal: new AbortController().signal, route: "GET /" });

  it.each([
    ["everyone", everyone],
    ["everyone, as the id of an object", { id: everyone }],
  ])("is never the one for %s", async (_, app) => {
    const adapter = open();
    for (let i = 0; i < 5; i++) await adapter.hold({ app }, options());
    // 4 of 10 are nearer to the end than 99 of 100.
    const held = await adapter.hold({ app, perUser: "ada" }, options());
    expect(held.closestRate).toMatchObject({ name: "perUser", left: 99 });
    expect(await adapter.hold({ app }, options())).not.toHaveProperty("closestRate");
    const who = { app, perUser: "ada" };
    expect((await adapter.ask(who, askAbout())).closestRate).toMatchObject({
      name: "perUser",
      left: 98,
    });
  });

  it("is absent when that one refused", async () => {
    const adapter = open();
    for (let i = 0; i < 10; i++) await adapter.hold({ app: everyone }, options());
    const who = { app: everyone, perUser: "ada" };
    const refused = await adapter.hold(who, options());
    expect(refused).toMatchObject({ ok: false, limit: "app" });
    expect(refused).not.toHaveProperty("closestRate");
    const asked = await adapter.ask(who, askAbout());
    expect(asked.answer).toMatchObject({ ok: false, limit: "app" });
    expect(asked.closestRate).toBeUndefined();
  });
});

describe("what the headers can say about every limit", () => {
  const minute = { minutes: 1 };
  function openLimits() {
    const store = new BreakableStore();
    const limits = defineLimits(
      {
        exact: rate(100, { hours: 1 }),
        pace: rate(60, minute, { burst: 5 }),
        nobody: rate(0, minute),
        blocks: rate(1, minute, { block: { for: { minutes: 10 } } }),
        day: quota(10, Every.DAY),
        week: quota({ free: 20, paid: 200 }, Every.WEEK),
        month: quota(30, Every.MONTH),
        year: quota(40, Every.YEAR),
        app: quota(50, Every.DAY),
        watched: quota(1, Every.DAY, { overLimit: OverLimit.LOG_ONLY }),
        cents: quota(500, Every.DAY, { counts: "cents" }),
        signIns: failures(5, minute),
        open: concurrency(5),
      },
      { store, log: () => undefined },
    );
    const hold = (who: Record<string, unknown>) =>
      adapterOf(limits).hold(who, { signal: new AbortController().signal, route: "GET /orders" });
    return { store, hold };
  }

  it("names the number and the period of each rate and quota that decides, and what is left", async () => {
    const { hold } = openLimits();
    const held = await hold({ exact: "ada", pace: "ada", day: "ada", month: "ada", year: "ada" });
    expect(held.policies()).toEqual([
      { name: "exact", most: 100, windowMs: HOUR, isSteady: true, left: 99, fullAgainMs: HOUR },
      { name: "pace", most: 60, windowMs: MINUTE, isSteady: true, left: 4, fullAgainMs: 1000 },
      { name: "day", most: 10, windowMs: DAY, isSteady: true, left: 9, fullAgainMs: DAY },
      {
        name: "month",
        most: 30,
        windowMs: 31 * DAY,
        isSteady: false,
        left: 29,
        fullAgainMs: 31 * DAY,
      },
      {
        name: "year",
        most: 40,
        windowMs: 365 * DAY,
        isSteady: false,
        left: 39,
        fullAgainMs: 365 * DAY,
      },
    ]);
    // The year began on a Thursday.
    const week = await hold({ week: { id: "ada", plan: "paid" } });
    expect(week.policies()).toEqual([
      {
        name: "week",
        most: 200,
        windowMs: 7 * DAY,
        isSteady: true,
        left: 199,
        fullAgainMs: 4 * DAY,
      },
    ]);
  });

  it("leaves out what a stranger shouldn't read, or couldn't", async () => {
    const { hold } = openLimits();
    const who = { app: everyone, watched: "ada", cents: "ada", signIns: "ada", open: "ada" };
    expect((await hold(who)).policies()).toEqual([]);
  });

  it("tells of a block, of a limit of 0, and of a quota that refused", async () => {
    const { hold } = openLimits();
    await hold({ blocks: "ada" });
    const blocked = await hold({ blocks: "ada", month: "ada" });
    expect(blocked.ok).toBe(false);
    expect(blocked.policies()).toMatchObject([
      { name: "blocks", most: 1, windowMs: MINUTE, left: 0, fullAgainMs: 10 * MINUTE },
      { name: "month", most: 30, left: 30, fullAgainMs: 0 },
    ]);
    expect((await hold({ nobody: "ada" })).policies()).toMatchObject([{ most: 0, left: 0 }]);
    for (let i = 0; i < 10; i++) await hold({ day: "ada" });
    const refused = await hold({ day: "ada" });
    expect(refused).toMatchObject({
      limit: "day",
      closestRate: { name: "day", size: 10, left: 0 },
    });
  });

  it("says only what is allowed while the store is away", async () => {
    const { hold, store } = openLimits();
    store.network = Network.NO_CONNECTION;
    expect((await hold({ day: "ada" })).policies()).toEqual([
      { name: "day", most: 10, windowMs: DAY, isSteady: true },
    ]);
  });
});

describe("a request that comes through a framework", () => {
  it("counts by its address when nobody can be named, with what its function threw", async () => {
    const { hold, inspect, notices } = openLimits();
    const error = new Error("no user");
    const nameless = () => "ip:1.2.3.4";
    await hold({ perUser: undefined }, { nameless, faults: { perUser: error } });
    expect((await inspect({ perUser: "ip:1.2.3.4" })).perUser?.left).toBe(99);
    const message = expect.stringContaining("the address counts instead");
    expect(notices).toMatchObject([
      { code: "CALLER_MISSING", route: "GET /orders", message, error },
    ]);
  });

  it("isn't asked for its address when it says who it is", async () => {
    const { hold } = openLimits();
    const nameless = vi.fn(() => "ip:1.2.3.4");
    await hold({ perUser: "ada" }, { nameless });
    expect(nameless).not.toHaveBeenCalled();
  });

  it("counts with all who have no name when its address is no text", async () => {
    const { hold } = openLimits();
    for (const nameless of [undefined, null, 7, {}])
      await hold({ perUser: undefined }, { nameless: () => nameless });
    expect(await hold({ perUser: undefined })).toMatchObject({ limits: { perUser: { left: 95 } } });
  });

  it("is refused with a bad cost when the function for it threw", async () => {
    const { hold, notices } = openLimits();
    const error = new Error("no body");
    expect(await hold({ tokens: "ada" }, { costFault: error })).toMatchObject({
      ok: false,
      reason: "BAD_COST",
      limit: "tokens",
    });
    expect(notices).toMatchObject([{ code: "COST_UNUSABLE", limit: "tokens", error }]);
  });

  it("is told of a missing cost only where the route itself names the limit", async () => {
    const { hold, notices } = openLimits();
    await hold({ tokens: "ada" });
    expect(notices).toEqual([]);
    await hold({ tokens: "ada" }, { marked: new Set(["tokens"]) });
    expect(notices).toMatchObject([{ code: "COST_UNUSABLE", limit: "tokens" }]);
  });

  it("is refused instead of waiting once the framework is closing", async () => {
    const { hold } = openLimits();
    await hold({ open: "ada" });
    let isClosing = false;
    const noWait = () => isClosing;
    const waits = follow(hold({ open: "ada" }, { noWait }));
    await pass(100);
    expect(waits.answer).toBeUndefined();
    isClosing = true;
    expect(await hold({ open: "ada" }, { noWait })).toMatchObject({ ok: false, reason: "CLOSING" });
  });

  it("gives everything back when its work was never started", async () => {
    const { hold, inspect } = openLimits();
    const who = { perUser: "ada", tokens: "ada", signIns: "ada", open: "ada" };
    const held = await hold(who, { cost: { tokens: 20 } });
    if (!held.ok) throw new Error("There was room");
    await held.cancel();
    await held.end({ failed: true });
    expect(await inspect(who)).toMatchObject({
      perUser: { left: 100 },
      tokens: { left: 50 },
      signIns: { left: 1 },
      open: { left: 1 },
    });
  });
});

describe("a request that asks for more while it holds something", () => {
  const upTo = (seconds: number, perCaller: number) => ({
    overLimit: { waitUpTo: { seconds }, maxWaiting: { perCaller } },
  });

  const left = async (asked: Promise<Readonly<Record<string, { readonly left: number }>>>) =>
    Object.fromEntries(Object.entries(await asked).map(([name, state]) => [name, state.left]));

  function openLogin(store = new BreakableStore()) {
    const decisions: Decision[] = [];
    let readActivity: () => readonly LimitActivity[] = () => [];
    const limits = defineLimits(
      {
        perAddress: failures(2, { minutes: 15 }, upTo(2, 10)),
        perAccount: failures(1, { minutes: 15 }, upTo(2, 2)),
        tokens: rate(100, { minutes: 1 }, { counts: "tokens", burst: 100, ...upTo(120, 1) }),
        perDay: rate(1, { days: 1 }),
        requests: rate(100, { minutes: 1 }),
        open: concurrency(5),
        jobs: concurrency(1, upTo(2, 2)),
        memory: concurrency(10, { counts: "memory" }),
      },
      {
        store,
        observe: [
          {
            decision: (one) => void decisions.push(one),
            start: (_, now) => {
              readActivity = now;
            },
          },
        ],
        log: () => undefined,
      },
    );
    const hold = (who: Record<string, unknown>, options: Partial<AdapterOptions> = {}) =>
      adapterOf(limits).hold(who, {
        signal: new AbortController().signal,
        route: "POST /",
        ...options,
      });
    const countOpen = () => {
      const open = readActivity().filter((one) => one.open > 0);
      return Object.fromEntries(open.map((one) => [one.limit, one.open]));
    };
    /** For those who have to get in. */
    const enter = async (...asked: Parameters<typeof hold>) => {
      const held = await hold(...asked);
      if (!held.ok) throw new Error(`${held.reason} at ${held.limit}`);
      return held;
    };
    const { inspect } = limits;
    return { store, decisions, hold, enter, inspect, countOpen };
  }

  it("counts once on the page of metrics, also with places for two callers at one limit", async () => {
    const { hold, enter, countOpen } = openLogin();
    const first = await enter({ jobs: "all" });
    const held = await enter({ perAddress: "office" });
    const second = follow(hold({ perAddress: "home", jobs: "all" }, { holding: [held] }));
    await pass(10);
    await first.end({ failed: false });
    await pass(10);
    expect(second.answer?.ok).toBe(true);
    expect(countOpen()).toEqual({ perAddress: 1, jobs: 1 });
  });

  it("gives nothing back that it holds from the limits of another app", async () => {
    const [ours, theirs] = [openLogin(), openLogin()];
    const held = await theirs.enter({ perAddress: "ada" });
    await ours.enter({ jobs: "all" });
    const waits = follow(ours.hold({ jobs: "all" }, { holding: [held] }));
    await pass(10);
    expect(waits.answer).toBeUndefined();
    expect(held.holds()).toEqual(["perAddress"]);
    expect(await left(theirs.inspect({ perAddress: "ada" }))).toEqual({ perAddress: 1 });
  });

  it("shows nobody's name in a log", async () => {
    const { enter } = openLogin();
    expect(inspect(await enter({ open: "ada" }), { showHidden: true })).not.toContain("ada");
  });

  it("keeps all of it when it can go on at once, with a single question", async () => {
    const { store, enter, inspect } = openLogin();
    const held = await enter({ perAddress: "office", tokens: "ada" }, { cost: { tokens: 40 } });
    const before = store.calls.length;
    await enter({ perAccount: "ada" }, { holding: [held] });
    expect(store.calls.slice(before)).toEqual(["check"]);
    expect(await left(inspect({ perAddress: "office", tokens: "ada" }))).toEqual({
      perAddress: 1,
      tokens: 60,
    });
  });

  it("gives back its attempts and units when it is refused, and keeps open work and plain rates", async () => {
    const { hold, enter, inspect } = openLogin();
    await enter({ perDay: "ada" });
    const who = {
      perAddress: "office",
      tokens: "ada",
      requests: "ada",
      open: "ada",
      memory: "ada",
    };
    const held = await enter(who, { cost: { tokens: 40, memory: 3 } });
    expect(await hold({ perDay: "ada" }, { holding: [held] })).toMatchObject({ limit: "perDay" });
    await pass(1);
    const now = { perAddress: 2, tokens: 100, requests: 99, open: 4, memory: 7 };
    expect(await left(inspect(who))).toEqual(now);
    await held.end({ failed: true });
    expect(await left(inspect(who))).toEqual({ ...now, open: 5, memory: 10 });
  });

  it("gives them back while it waits, so that others go on, and has all of them afterwards", async () => {
    const { hold, enter, inspect } = openLogin();
    const first = await enter({ perAddress: "office", perAccount: "ada" });
    const held = await enter({ perAddress: "office" });
    expect(held.holds()).toEqual(["perAddress"]);
    const second = follow(hold({ perAccount: "ada" }, { holding: [held] }));
    await pass(10);
    expect(held.holds()).toEqual([]);
    const colleague = await enter({ perAddress: "office", perAccount: "bob" });
    await colleague.end({ failed: false });
    expect(second.answer).toBeUndefined();
    await first.end({ failed: false });
    await pass(1);
    expect(second.answer?.ok).toBe(true);
    const who = { perAddress: "office", perAccount: "ada" };
    expect(await left(inspect(who))).toEqual({ perAddress: 1, perAccount: 0 });
    for (const one of [held, second.answer]) if (one?.ok) await one.end({ failed: true });
    expect(await left(inspect(who))).toEqual({ perAddress: 1, perAccount: 0 });
  });

  it.each(["perAccount", "jobs"])(
    "gives them back also when it goes behind somebody who came earlier, at %s",
    async (limit) => {
      const { hold, enter } = openLogin();
      await enter({ [limit]: "ada" });
      void hold({ [limit]: "ada" });
      await pass(10);
      const held = await enter({ perAddress: "office" });
      const second = follow(hold({ [limit]: "ada" }, { holding: [held] }));
      await pass(10);
      expect(second.answer).toBeUndefined();
      for (const user of ["bob", "eve"]) await enter({ perAddress: "office", [limit]: user });
    },
  );

  it("doesn't count for its caller where it is in already", async () => {
    const shared = { waitUpTo: { minutes: 1 }, maxWaiting: { perCaller: 2 } };
    const limits = defineLimits(
      {
        perUser: rate(100, { minutes: 1 }),
        perAccount: failures(1, { minutes: 15 }, upTo(5, 9)),
        tokens: rate(100, { minutes: 1 }, { counts: "tokens", burst: 100, overLimit: shared }),
      },
      { log: () => undefined },
    );
    const hold = (who: Record<string, unknown>, options: Partial<AdapterOptions> = {}) =>
      adapterOf(limits).hold(who, { signal: new AbortController().signal, route: "/", ...options });
    const comes = (tokens: number) =>
      hold({ perUser: "ada", tokens: everyone }, { cost: { tokens } });
    await comes(90);
    const held = await comes(10);
    if (!held.ok) throw new Error("There was room");
    await hold({ perAccount: "ada" });
    // This one gives its 10 back while it waits for the account, and stays the one who has them.
    const goesOn = follow(hold({ perAccount: "ada" }, { holding: [held] }));
    await pass(10);
    const others = [];
    for (let i = 0; i < 3; i++) {
      others.push(follow(comes(50)));
      await pass(10);
    }
    expect(goesOn.answer).toBeUndefined();
    expect(others.map(({ answer }) => answer?.ok)).toEqual([undefined, undefined, false]);
  });

  it("counts a real cost once when all of it was asked for again", async () => {
    const { hold, enter, inspect } = openLogin();
    const first = await enter({ perAccount: "ada" });
    const held = await enter({ tokens: "ada" }, { cost: { tokens: 40 } });
    const second = follow(hold({ perAccount: "ada" }, { holding: [held] }));
    await pass(10);
    await first.end({ failed: false });
    await pass(1);
    for (const one of [held, second.answer]) {
      if (!one?.ok) throw new Error("There was room");
      one.setCost({ tokens: 10 });
      await one.end({ failed: false });
    }
    expect(await left(inspect({ tokens: "ada" }))).toEqual({ tokens: 90 });
  });

  it("gives nothing back of work that has ended", async () => {
    const { hold, enter, inspect } = openLogin();
    await enter({ perDay: "ada" });
    const held = await enter({ perAddress: "office", tokens: "ada" }, { cost: { tokens: 40 } });
    await held.end({ failed: true });
    await hold({ perDay: "ada" }, { holding: [held] });
    await pass(1);
    const now = { perAddress: 1, tokens: 60 };
    expect(await left(inspect({ perAddress: "office", tokens: "ada" }))).toEqual(now);
  });

  it("asks only once when it has nothing to give back", async () => {
    const { store, hold, enter } = openLogin();
    await enter({ perAccount: "ada" });
    const held = await enter({ requests: "ada" });
    const before = store.calls.length;
    void hold({ perAccount: "ada" }, { holding: [held] });
    await pass(10);
    expect(store.calls.slice(before)).toEqual(["check"]);
  });

  /** The account gets free while the request gives back its 50 tokens, for which a large one waits. */
  async function askWhileAccountGetsFree(takeMeanwhile: (store: BreakableStore) => void) {
    const { store, hold, enter } = openLogin();
    await enter({ tokens: "team" }, { cost: { tokens: 50 } });
    const first = await enter({ perAccount: "ada" });
    const held = await enter({ tokens: "team" }, { cost: { tokens: 50 } });
    await pass(1);
    const large = follow(hold({ tokens: "team" }, { cost: { tokens: 100 } }));
    await pass(1);
    store.answersAfterMs = 10;
    const second = follow(hold({ perAccount: "ada" }, { holding: [held] }));
    await pass(15);
    void first.end({ failed: false });
    takeMeanwhile(store);
    await pass(100);
    return { second, large };
  }

  it("goes on right after that when all of it has room, past those who came later", async () => {
    const { second, large } = await askWhileAccountGetsFree(() => undefined);
    expect(second).toMatchObject({ answer: { ok: true }, afterMs: 30 });
    expect(large.answer).toBeUndefined();
  });

  it("isn't refused at a full line where it was in already", async () => {
    const { second, large } = await askWhileAccountGetsFree((store) => {
      const elsewhere = openLogin(store.forOtherProcess());
      void elsewhere.hold({ tokens: "team" }, { cost: { tokens: 50 } });
    });
    expect(second.answer).toBeUndefined();
    await pass(30 * SECOND);
    expect(second.answer?.ok).toBe(true);
    expect(large.answer).toBeUndefined();
  });

  it("is refused at a full line where it wasn't, like everybody", async () => {
    const { hold, enter, inspect } = openLogin();
    await enter({ perAccount: "ada" });
    for (let i = 0; i < 2; i++) void hold({ perAccount: "ada" });
    const held = await enter({ perAddress: "office" });
    const late = await hold({ perAccount: "ada" }, { holding: [held] });
    expect(late).toMatchObject({ reason: "TOO_MANY_WAITING", limit: "perAccount" });
    expect(await left(inspect({ perAddress: "office" }))).toEqual({ perAddress: 2 });
  });

  it("stands where the first of several came", async () => {
    const { hold, enter } = openLogin();
    const first = await enter({ perAccount: "ada" });
    const held = await enter({ perAddress: "office" });
    await pass(10);
    const later = follow(hold({ perAccount: "ada" }));
    await pass(10);
    const holding = [held, await enter({ requests: "ada" })];
    const earlier = follow(hold({ perAccount: "ada" }, { holding }));
    await pass(10);
    await first.end({ failed: false });
    await pass(1);
    expect([earlier.answer?.ok, later.answer?.ok]).toEqual([true, undefined]);
  });

  it.each([
    ["comes", Network.UP],
    ["is lost", Network.LOSES_ANSWERS],
  ])(
    "stands where it came with simple limits, when the answer about them %s",
    async (_, network) => {
      const { store, hold, enter } = openLogin();
      const first = await enter({ perAccount: "ada" });
      store.network = network;
      const entering = enter({ requests: "ada" });
      store.network = Network.UP;
      await pass(10);
      const later = follow(hold({ perAccount: "ada" }));
      await pass(store.deadlineMs);
      const held = await enter({ open: "ada" }, { holding: [await entering] });
      const earlier = follow(hold({ perAccount: "ada" }, { holding: [held] }));
      await pass(10);
      await first.end({ failed: false });
      await pass(1);
      expect([earlier.answer?.ok, later.answer?.ok]).toEqual([true, undefined]);
    },
  );

  it("may wait for as long as the limit says from this question on", async () => {
    const { hold, enter } = openLogin();
    await enter({ perAccount: "ada" });
    const first = await enter({ perAddress: "office" });
    await pass(1);
    const second = await enter({ perAddress: "office" });
    await pass(1500);
    const inFront = follow(hold({ perAccount: "ada" }, { holding: [first] }));
    await pass(100);
    const behind = follow(hold({ perAccount: "ada" }, { holding: [second] }));
    await pass(3000);
    for (const waits of [inFront, behind])
      expect(waits).toMatchObject({ answer: { reason: "OVER_LIMIT" }, afterMs: 2000 });
  });

  it("gives nothing back when its caller leaves, since an attempt that nobody saw the end of may have failed", async () => {
    const { store, hold, enter, inspect } = openLogin();
    const held = await enter({ perAddress: "office" });
    store.answersAfterMs = 10;
    const leaves = new AbortController();
    const asked = follow(hold({ perAccount: "ada" }, { holding: [held], signal: leaves.signal }));
    await pass(5);
    leaves.abort();
    await pass(50);
    expect(asked.answer).toMatchObject({ reason: "CALLER_LEFT" });
    store.answersAfterMs = 0;
    expect(await left(inspect({ perAddress: "office" }))).toEqual({ perAddress: 1 });
  });

  it("asks nothing any more when its caller leaves while it gives back", async () => {
    const { store, hold, enter } = openLogin();
    await enter({ perAccount: "ada" });
    const held = await enter({ perAddress: "office" });
    store.answersAfterMs = 10;
    const before = store.calls.length;
    const leaves = new AbortController();
    void hold({ perAccount: "ada" }, { holding: [held], signal: leaves.signal });
    await pass(15);
    leaves.abort();
    await pass(50);
    expect(store.calls.slice(before)).toEqual(["check", "finish"]);
  });

  it("lets others have what is free while it gave back what it held and a limit of its own is full", async () => {
    const upTo20 = { overLimit: { waitUpTo: { seconds: 20 } } };
    const limits = defineLimits(
      {
        perAddress: failures(100, { minutes: 1 }),
        gpu: concurrency(10, { counts: "units", ...upTo20 }),
        jobs: concurrency(1, upTo20),
      },
      { log: () => undefined },
    );
    const about = { signal: new AbortController().signal, route: "POST /" };
    const hold = (jobs: string, units: number, holding: HeldOpen<string, string, boolean>[] = []) =>
      follow(
        adapterOf(limits).hold({ gpu: everyone, jobs }, { ...about, cost: { units }, holding }),
      );
    hold("ada", 5);
    const held = await adapterOf(limits).hold({ perAddress: "office" }, about);
    if (!held.ok) throw new Error("There was room");
    const large = hold("ada", 8, [held]);
    await pass(10);
    const small = hold("bob", 2);
    await pass(10);
    expect([large, small].map(({ answer }) => answer?.ok)).toEqual([undefined, true]);
  });

  it("keeps a real cost that is known already", async () => {
    const { hold, enter, inspect } = openLogin();
    await enter({ perDay: "ada" });
    const held = await enter({ tokens: "ada" }, { cost: { tokens: 40 } });
    held.setCost({ tokens: 10 });
    await hold({ perDay: "ada" }, { holding: [held] });
    await held.end({ failed: false });
    expect(await left(inspect({ tokens: "ada" }))).toEqual({ tokens: 90 });
  });

  it("is told to observers with each limit once, and again only where it is refused", async () => {
    const { decisions, hold, enter } = openLogin();
    const first = await enter({ perAccount: "ada" });
    const held = await enter({ perAddress: "office" });
    const waits = follow(hold({ perAccount: "ada" }, { holding: [held] }));
    await pass(1);
    for (let i = 0; i < 2; i++) await enter({ perAddress: "office" });
    await first.end({ failed: false });
    await pass(3000);
    expect(waits.answer).toMatchObject({ reason: "OVER_LIMIT", limit: "perAddress" });
    const other = await enter({ perAccount: "bob" });
    const holding = [await enter({ tokens: "bob" })];
    await pass(100);
    const second = follow(hold({ perAccount: "bob" }, { holding }));
    await pass(500);
    await other.end({ failed: false });
    await pass(1);
    expect(second.answer?.ok).toBe(true);
    expect(decisions.at(-1)?.waitedMs).toBe(500);
    const told = decisions.map(({ limits }) => limits.map(({ name, outcome }) => [name, outcome]));
    expect(told.slice(4)).toEqual([
      [
        ["perAddress", "REFUSED"],
        ["perAccount", "WAITED"],
      ],
      [["perAccount", "PASSED"]],
      [["tokens", "PASSED"]],
      [["perAccount", "WAITED"]],
    ]);
  });

  it("gives back what was charged too late, also when it has asked for more meanwhile", async () => {
    const store = new BreakableStore();
    const wait = { overLimit: { waitUpTo: { seconds: 20 } }, whenStoreDown: { countInProcess: 1 } };
    const limits = defineLimits(
      {
        tokens: rate(100, { hours: 1 }, { counts: "tokens" }),
        second: rate(9, { seconds: 10 }, wait),
      },
      { store, log: () => undefined },
    );
    const about = { signal: new AbortController().signal, route: "/", cost: { tokens: 10 } };
    const held = await adapterOf(limits).hold({ tokens: "ada" }, about);
    if (!held.ok) throw new Error("There was room");
    store.answersAfterMs = 700;
    void follow(limits.take({ second: "ada" }));
    await pass(1);
    const asked = follow(adapterOf(limits).hold({ second: "ada" }, { ...about, holding: [held] }));
    await pass(1);
    store.answersAfterMs = 0;
    // After 500 ms this process has no room for it, so it asks for both limits as one question, and gets in. The answer to
    // its first question comes 200 ms later.
    await pass(1000);
    expect(asked.answer?.ok).toBe(true);
    const states = limits.inspect({ tokens: "ada", second: "ada" });
    await pass(1);
    expect(await states).toMatchObject({ tokens: { left: 90 }, second: { left: 7 } });
  });

  it("gives back also what the store has charged for it too late", async () => {
    const { store, hold, enter, inspect } = openLogin();
    await enter({ perDay: "ada" });
    store.answersAfterMs = 600;
    const asked = follow(enter({ tokens: "ada" }, { cost: { tokens: 40 } }));
    await pass(1);
    store.answersAfterMs = 0;
    // The process lets it in by itself after 500 ms, and the answer of the store comes 100 ms later.
    await pass(520);
    const held = asked.answer;
    if (held === undefined) throw new Error("It had time to get in");
    await hold({ perDay: "ada" }, { holding: [held] });
    await pass(200);
    expect(await left(inspect({ tokens: "ada" }))).toEqual({ tokens: 100 });
    await held.end({ failed: false });
    await pass(10);
    expect(await left(inspect({ tokens: "ada" }))).toEqual({ tokens: 100 });
  });
});

describe("a question that is asked without `hold`", () => {
  const minute = { minutes: 1 };
  const STORES = [
    ["memory", () => memory()],
    ["another store", () => new BreakableStore()],
  ] as const;

  function openAsked(store: Store, options: Partial<LimitsOptions> = {}) {
    const heard: unknown[] = [];
    const noPlan = () => {
      throw new Error("no plan");
    };
    const limits = defineLimits(
      {
        exact: rate(3, minute),
        pace: rate(60, minute, { burst: 5 }),
        app: rate(1000, minute),
        far: rate(1000, minute),
        nobody: rate(0, minute),
        plan: rate({ free: 5 }, minute),
        broken: rate(noPlan, minute, { fallback: 3 }),
        blocks: rate(1, minute, { block: { for: { minutes: 10 } } }),
        day: quota(2, Every.DAY),
        tokens: rate(50, minute, { counts: "tokens" }),
        cents: quota(500, Every.DAY, { counts: "cents" }),
        watched: rate(1, minute, { overLimit: OverLimit.LOG_ONLY }),
        waits: rate(5, minute, { overLimit: { waitUpTo: { seconds: 5 } } }),
        open: concurrency(5),
        signIns: failures(5, minute),
      },
      {
        store,
        log: ({ code, limit, route, error }) => void heard.push({ code, limit, route, error }),
        observe: [
          {
            // How long it took differs, and whether it took any time doesn't.
            decision: ({ storeMs, ...decision }) =>
              void heard.push({ ...decision, wasAsked: storeMs > 0 }),
          },
          { ended: (work) => void heard.push({ ...work, heldMs: Math.round(work.heldMs) }) },
        ],
        ...options,
      },
    );
    const adapter = adapterOf(limits);
    const hold = (who: Record<string, unknown>, own: Partial<AdapterOptions> = {}) =>
      adapter.hold(who, { signal: new AbortController().signal, route: "GET /orders", ...own });
    return { ...limits, adapter, hold, heard };
  }

  const QUESTIONS: readonly {
    readonly who: Readonly<Record<string, unknown>>;
    readonly says?: Omit<Partial<AskAbout>, "route" | "hasLeft">;
  }[] = [
    { who: { exact: "ada" } },
    { who: { exact: "ada", pace: "ada", app: everyone } },
    { who: { app: { id: everyone }, pace: 7, exact: skip } },
    { who: { pace: { id: "7", plan: "free" } } },
    { who: { exact: skip, pace: skip } },
    { who: { exact: "ada", pace: "ada" } },
    { who: { pace: "ada", exact: "ada" } },
    { who: { exact: "ada" } },
    { who: { nobody: "ada" } },
    { who: {} },
    { who: { plan: { id: "ada", plan: "free" }, app: "ada" } },
    { who: { plan: "ada" } },
    { who: { broken: "ada" } },
    { who: { blocks: "ada", day: "ada" } },
    { who: { blocks: "ada", day: "ada" } },
    { who: { day: "ada" } },
    { who: { day: "ada" } },
    { who: { app: everyone } },
    { who: { blocks: "eve" } },
    { who: { blocks: "eve" } },
    { who: { watched: "eve" } },
    { who: { watched: "eve" } },
    { who: { tokens: "ada", exact: "bob" }, says: { cost: { tokens: 20 } } },
    { who: { tokens: "ada", exact: "bob" }, says: { cost: { tokens: 40 } } },
    { who: { tokens: "ada" }, says: { cost: { tokens: 60 } } },
    { who: { tokens: "ada", day: "bob" }, says: { cost: { tokens: "many" } } },
    { who: { day: "bob", cents: "ada" }, says: { costFault: new Error("no body") } },
    { who: { tokens: "bob", cents: "bob" }, says: { cost: { tokens: 2, cents: 3 } } },
    { who: { tokens: "bob" } },
    { who: { tokens: "bob" }, says: { marked: new Set(["tokens"]) } },
    { who: { watched: "ada", exact: "eve" } },
    { who: { watched: "ada", exact: "eve" } },
    { who: { exact: undefined }, says: { nameless: () => "the address" } },
    {
      who: { exact: undefined, plan: undefined },
      says: { faults: { exact: new Error("no session") }, nameless: () => "the address" },
    },
    { who: { exact: "user:undefined", pace: Number.NaN } },
  ];

  it.each(
    STORES.flatMap(([name, openStore]) =>
      [undefined, Override.LOG_ONLY, Override.OFF].map((override) => ({
        name,
        openStore,
        override,
      })),
    ),
  )(
    "is answered and reported like with hold, by $name, when the override says $override",
    async ({ openStore, override }) => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      // Each look at the clock takes a moment, as it does in a program.
      const readClock = performance.now.bind(performance);
      let looks = 0;
      vi.spyOn(performance, "now").mockImplementation(() => readClock() + ++looks / 10_000);
      const asks = openAsked(openStore(), { override: () => override });
      const holds = openAsked(openStore(), { override: () => override });
      for (const { who, says } of QUESTIONS) {
        const asked = await asks.adapter.ask(who, askAbout(says));
        const held = await holds.hold(who, says);
        const { answer } = asked;
        // `hold` answers with functions beside these.
        expect(held).toMatchObject(answer);
        expect(answer.ok || answer.limit).toBe(held.ok || held.limit);
        expect(Object.keys(answer.limits)).toEqual(Object.keys(held.limits));
        expect(asked.closestRate).toEqual(held.closestRate);
        expect(asked.policies()).toEqual(held.policies());
        await pass(250);
        if (held.ok) await held.end();
      }
      expect(asks.heard).toEqual(holds.heard);
      const decisions = asks.heard.filter((one) => (one as Decision).waitedMs !== undefined);
      expect(decisions).toHaveLength(QUESTIONS.length);
    },
  );

  it("is for all limits at which nobody holds a place or waits", () => {
    const { adapter } = openAsked(memory());
    const names = [...adapter.kinds.keys()];
    expect(names.filter(adapter.needsHold)).toEqual(["waits", "open", "signIns"]);
  });

  it("is answered at once by memory, and nobody has to look at the answer", async () => {
    const { adapter, heard } = openAsked(memory());
    const answers = [1, 2, 3, 4].map(() => adapter.ask({ exact: "ada" }, askAbout()));
    expect(answers).toMatchObject([true, true, true, false].map((ok) => ({ answer: { ok } })));
    const { adapter: other } = openAsked(new BreakableStore());
    expect(await other.ask({ exact: "ada" }, askAbout())).toMatchObject({ answer: { ok: true } });
    await pass(HOUR);
    expect(heard.filter((one) => (one as Notice).code !== undefined)).toEqual([]);
  });

  it("is refused at once during a pause that memory knows of", async () => {
    const { adapter, pause, hold } = openAsked(memory());
    await pause({ exact: "ada" }, { seconds: 5 });
    const refused = { ok: false, reason: "OVER_LIMIT", limit: "exact", retryAfterMs: 5001 };
    expect(adapter.ask({ exact: "ada" }, askAbout())).toMatchObject({ answer: refused });
    expect(await hold({ exact: "ada" })).toMatchObject(refused);
  });

  it.each(STORES)("is refused once the limits are closed, by %s", async (_, openStore) => {
    const { adapter, close } = openAsked(openStore());
    await close({ within: { seconds: 0 } });
    const { answer } = await adapter.ask({ exact: "ada" }, askAbout());
    expect(answer).toMatchObject({ ok: false, reason: "CLOSING", limits: {} });
  });

  it.each(STORES)("names its route only for a notice, by %s", async (_, openStore) => {
    const { adapter, heard } = openAsked(openStore(), { observe: [] });
    let named = 0;
    const route = () => {
      named++;
      return "GET /orders";
    };
    const plan = { id: "ada", plan: "free" };
    const about = askAbout({ route, cost: { tokens: 2 } });
    await adapter.ask({ exact: "ada", plan, blocks: "ada", tokens: "ada" }, about);
    expect(named).toBe(0);
    await adapter.ask({ plan: "ada" }, about);
    for (let i = 0; i < 2; i++) await adapter.ask({ watched: "ada" }, about);
    expect(heard).toMatchObject([
      { code: "SIZE_UNUSABLE", limit: "plan", route: "GET /orders" },
      { code: "WOULD_REFUSE", limit: "watched", route: "GET /orders" },
    ]);
  });

  it("asks an override once for each question", async () => {
    let asked = 0;
    const { adapter } = openAsked(new BreakableStore(), {
      override: () => {
        asked++;
        return undefined;
      },
    });
    await adapter.ask({ exact: "ada" }, askAbout());
    expect(asked).toBe(1);
  });

  it("counts nothing for whoever has left while the store took its time", async () => {
    const store = new BreakableStore();
    const { adapter, inspect, heard } = openAsked(store);
    let looked = 0;
    const hasLeft = () => {
      looked++;
      return true;
    };
    store.answersAfterMs = 50;
    for (const left of [3, 0]) {
      const who = { exact: "ada", tokens: "ada" };
      const about = askAbout({ hasLeft, cost: { tokens: 20 } });
      const asked = follow(Promise.resolve(adapter.ask(who, about)));
      await pass(200);
      expect(asked.answer?.answer).toEqual({
        ok: false,
        reason: "CALLER_LEFT",
        canRetry: true,
        limits: {},
      });
      const seen = follow(inspect({ exact: "ada", tokens: "ada" }));
      await pass(200);
      expect(seen.answer).toMatchObject({ exact: { left }, tokens: { left: 50 } });
      for (let i = 0; i < 3; i++) void adapter.ask({ exact: "ada" }, askAbout());
      await pass(200);
    }
    expect(looked).toBe(2);
    const reasons = heard.map((one) => (one as { reason?: string }).reason);
    expect(reasons.filter((reason) => reason === "CALLER_LEFT")).toHaveLength(2);
  });

  it("tells whoever has left so at once, however long the store needs to take it back", async () => {
    const store = new BreakableStore();
    const { adapter } = openAsked(store);
    store.answersAfterMs = 50;
    store.arrivesAfterMs = { finish: 300 };
    const about = askAbout({ hasLeft: () => true });
    const asked = follow(Promise.resolve(adapter.ask({ exact: "ada" }, about)));
    await pass(50);
    expect(asked.answer?.answer).toMatchObject({ reason: "CALLER_LEFT" });
  });

  it("names the first of two limits that are equally close to their end", async () => {
    const { adapter, hold } = openAsked(memory());
    const { closestRate } = await adapter.ask({ far: "ada", app: "ada" }, askAbout());
    expect(closestRate?.name).toBe("far");
    expect((await hold({ app: "bob", far: "bob" })).closestRate?.name).toBe("app");
  });
});

describe("work that is followed after `ask` has let it in", () => {
  const LONGEST = 10 * MINUTE;

  function openLimits(store: Store) {
    const heard: EndedWork[] = [];
    const said: string[] = [];
    const limits = defineLimits(
      {
        perUser: rate(5, { minutes: 1 }),
        perTeam: rate(5, { minutes: 1 }),
        tokens: rate(50, { hours: 1 }, { counts: "tokens" }),
        cents: quota(50, Every.YEAR, { counts: "cents" }),
      },
      {
        store,
        log: ({ code }) => said.push(code),
        longestWork: { milliseconds: LONGEST },
        observe: [{ ended: (work) => void heard.push(work) }],
      },
    );
    const left = async () => {
      // A correction after the end of the work is on its way first.
      await pass(1);
      const states = follow(limits.inspect({ tokens: "ada", cents: "ada" }));
      await pass(1);
      return [states.answer?.tokens?.left, states.answer?.cents?.left];
    };
    return { ...limits, adapter: adapterOf(limits), heard, said, left };
  }

  const about = () => ({ route: "GET /", signal: new AbortController().signal });

  async function openFollowed({
    within,
    moves,
    followedAfterMs = 100,
  }: {
    readonly within?: number;
    readonly moves?: () => boolean;
    readonly followedAfterMs?: number;
  } = {}) {
    const limits = openLimits(memory());
    const caller = new AbortController();
    const asked = await limits.adapter.ask({ perUser: "ada", perTeam: skip }, askAbout());
    if (!asked.answer.ok) throw new Error("There was room");
    if (within !== undefined) await limits.close({ within: { milliseconds: within } });
    await pass(followedAfterMs);
    const work = asked.follow({ route: "GET /", signal: caller.signal, moves });
    return { ...limits, work, answer: asked.answer, caller };
  }

  it("changes no count when it ends, and tells no observer", async () => {
    const { work, answer, heard, said, inspect } = await openFollowed();
    expect(work.limits).toBe(answer.limits);
    work.setCost({ tokens: 20 });
    await work.end();
    await work.end({ failed: true });
    expect([heard, said]).toEqual([[], []]);
    expect((await inspect({ perUser: "ada" })).perUser?.left).toBe(4);
  });

  const STORES = [
    { by: "memory", openStore: () => memory() },
    { by: "another store", openStore: () => new BreakableStore() },
  ];
  const ASKS = [
    { what: "one limit", who: { tokens: "ada" }, cost: { tokens: 20 }, left: [30, 50] },
    {
      what: "two limits and a rate",
      who: { perUser: "ada", tokens: "ada", cents: "ada" },
      cost: { tokens: 20, cents: 10 },
      left: [30, 40],
    },
    { what: "no estimate", who: { tokens: "ada", cents: "ada" }, cost: undefined, left: [49, 49] },
  ];
  const BY_EACH = STORES.flatMap((store) => ASKS.map((asks) => ({ ...store, ...asks })));

  it.each(BY_EACH)(
    "corrects its cost as often as it is told, with $what, by $by",
    async ({ openStore, who, cost, left }) => {
      const limits = openLimits(openStore());
      const asked = await limits.adapter.ask(who, askAbout({ cost }));
      expect(await limits.left()).toEqual(left);
      const work = asked.follow(about());
      const cents = "cents" in who ? 44 : 50;
      work.setCost({ tokens: 5, cents: 6 });
      await work.end();
      expect(await limits.left()).toEqual([45, cents]);
      work.setCost({ tokens: 35 });
      expect(await limits.left()).toEqual([15, cents]);
      work.setCost({ tokens: 0 });
      expect(await limits.left()).toEqual([50, cents]);
      expect(limits.heard).toEqual([]);
    },
  );

  it.each(STORES)("costs what was estimated when nobody follows it, by $by", async (store) => {
    const { adapter, left } = openLimits(store.openStore());
    await adapter.ask({ tokens: "ada" }, askAbout({ cost: { tokens: 20 } }));
    await pass(LONGEST);
    expect(await left()).toEqual([30, 50]);
  });

  it.each(STORES)(
    "keeps nobody waiting who closes the limits, and is corrected also afterwards, by $by",
    async ({ openStore }) => {
      const store = openStore();
      const { adapter, close } = openLimits(store);
      const asked = await adapter.ask({ tokens: "ada" }, askAbout({ cost: { tokens: 20 } }));
      const closing = follow(close({ within: { seconds: 20 } }).then(() => "closed"));
      await pass(100);
      expect(closing.answer).toBe("closed");
      const work = asked.follow(about());
      work.setCost({ tokens: 5 });
      await work.end();
      expect(await openLimits(store).left()).toEqual([45, 50]);
    },
  );

  it.each([
    { when: "before the store has answered", followedAfterMs: 520 },
    { when: "only when it has", followedAfterMs: 700 },
  ])(
    "corrects also what the store has charged too late, when it is followed $when",
    async ({ followedAfterMs }) => {
      const store = new BreakableStore();
      const { adapter, left } = openLimits(store);
      store.answersAfterMs = 600;
      const cost = { tokens: 20 };
      const asked = follow(Promise.resolve(adapter.ask({ tokens: "ada" }, askAbout({ cost }))));
      await pass(1);
      store.answersAfterMs = 0;
      // This process lets it in by itself after 500 ms.
      await pass(followedAfterMs - 1);
      const work = asked.answer?.follow(about());
      await pass(200);
      work?.setCost({ tokens: 5 });
      await work?.end();
      expect(await left()).toEqual([45, 50]);
    },
  );

  it("is told to stop at once when its caller had left before it began", async () => {
    const { adapter } = openLimits(memory());
    const asked = await adapter.ask({ perUser: "ada" }, askAbout());
    const work = asked.follow({ route: "GET /", signal: AbortSignal.abort("gone") });
    expect(work.signal).toMatchObject({ aborted: true, reason: "gone" });
    await work.end();
  });

  it("says when nothing counts its cost", async () => {
    const { work, said, inspect } = await openFollowed();
    work.setCost({ token: 20 });
    await work.end();
    expect(said).toEqual(["COST_UNUSABLE"]);
    expect((await inspect({ perUser: "ada" })).perUser?.left).toBe(4);
  });

  it("is told when its caller leaves, and when it runs too long", async () => {
    const { work, caller } = await openFollowed();
    expect(work.signal.aborted).toBe(false);
    caller.abort("left");
    expect(work.signal.reason).toBe("left");
    const { work: long } = await openFollowed();
    const { work: moving } = await openFollowed({ moves: () => true });
    await pass(LONGEST - 1000);
    expect(long.signal.aborted).toBe(false);
    await pass(MINUTE);
    expect(long.signal.reason).toMatchObject({ message: expect.stringContaining("longestWork") });
    expect(moving.signal.aborted).toBe(false);
    const { work: late } = await openFollowed({ followedAfterMs: LONGEST - 1000 });
    await pass(MINUTE);
    expect(late.signal.aborted).toBe(true);
  });

  it("is waited for when the process closes", async () => {
    const { work, close } = await openFollowed();
    const closing = follow(close({ within: { seconds: 5 } }).then(() => "closed"));
    await pass(1000);
    expect(closing.answer).toBeUndefined();
    await work.end();
    await pass(100);
    expect(closing.answer).toBe("closed");
  });

  it("has as long as `close` was given, also when it is followed only afterwards", async () => {
    const { work } = await openFollowed({ within: 5000 });
    await pass(4800);
    expect(work.signal.aborted).toBe(false);
    await pass(200);
    expect(work.signal.reason).toMatchObject({ message: "The process is shutting down" });
    const { work: ends } = await openFollowed({ within: 5000 });
    await ends.end();
    await pass(100);
    // Nothing keeps the process alive any more.
    expect(vi.getTimerCount()).toBe(0);
    await pass(6000);
    expect(ends.signal.aborted).toBe(false);
  });

  it("is told to stop also when it begins while the process has given up on other work", async () => {
    const store = new BreakableStore();
    const limits = defineLimits(
      { perUser: rate(5, { minutes: 1 }), open: concurrency(5) },
      { store, log: () => undefined },
    );
    await limits.hold({ open: "bob" });
    const asked = await adapterOf(limits).ask({ perUser: "ada" }, askAbout());
    store.answersAfterMs = 300;
    const closing = limits.close({ within: { milliseconds: 100 } });
    await pass(200);
    const work = asked.follow(about());
    await pass(1000);
    await closing;
    expect(work.signal.reason).toMatchObject({ message: "The process is shutting down" });
  });
});

describe("the end of a request, for observers", () => {
  async function openObserved() {
    const ended: (readonly string[])[] = [];
    const store = new BreakableStore();
    const limits = defineLimits(
      {
        perUser: rate(5, { minutes: 1 }, { overLimit: { waitUpTo: { seconds: 5 } } }),
        tokens: rate(50, { minutes: 1 }, { counts: "tokens" }),
        open: concurrency(5),
        signIns: failures(5, { minutes: 1 }),
      },
      { store, log: () => undefined, observe: [{ ended: ({ limits }) => ended.push(limits) }] },
    );
    const end = async (who: Record<string, unknown>, cost?: Record<string, number>) => {
      const signal = new AbortController().signal;
      const nameless = () => "10.0.0.1";
      const held = await adapterOf(limits).hold(who, { signal, route: "GET /", cost, nameless });
      if (!held.ok) throw new Error(held.reason);
      await held.end({ failed: false });
      return ended;
    };
    return { store, end };
  }

  it.each([
    { what: "a rate", who: { perUser: "ada" } },
    { what: "a rate that counts tokens", who: { tokens: "ada" }, cost: { tokens: 5 } },
    { what: "a rate, when open work was skipped", who: { perUser: "ada", open: skip } },
    { what: "nothing", who: {} },
  ])("isn't told when it was counted by $what", async ({ who, cost }) => {
    const { end } = await openObserved();
    expect(await end(who, cost)).toEqual([]);
  });

  it("is told when the framework had to name whoever holds the place", async () => {
    const { end } = await openObserved();
    expect(await end({ open: undefined })).toEqual([["open"]]);
  });

  it("is told with all its limits when it held a place, also while the store is away", async () => {
    const { store, end } = await openObserved();
    await end({ perUser: "ada", open: "ada" });
    expect(await end({ signIns: "ada" })).toEqual([["perUser", "open"], ["signIns"]]);
    store.network = Network.NO_CONNECTION;
    expect(await end({ open: "ada" })).toHaveLength(3);
  });
});

it("knows which limits anybody has asked, with a framework or without one", async () => {
  const limits = defineLimits({
    byRoute: rate(5, { minutes: 1 }),
    byHand: rate(5, { minutes: 1 }),
    byRun: concurrency(5),
    skipped: rate(5, { minutes: 1 }),
    never: rate(5, { minutes: 1 }),
  });
  const adapter = adapterOf(limits);
  const findAsked = () => [...adapter.kinds.keys()].filter((name) => adapter.wasAsked(name));
  await limits.inspect({ never: "ada" });
  await limits.reset({ never: "ada" });
  expect(findAsked()).toEqual([]);
  await adapter.hold({ byRoute: "ada" }, { signal: new AbortController().signal, route: "GET /" });
  void (await limits.take({ byHand: "ada", skipped: skip })).ok;
  await limits.run({ byRun: "ada" }, () => undefined);
  expect(findAsked()).toEqual(["byRoute", "byHand", "byRun", "skipped"]);
  expect(adapter.wasAsked("unknown")).toBe(false);
});

it("lets a request in that has no limit left to be asked for", async () => {
  const { adapter } = openLimits();
  const held = await adapter.hold({}, { signal: new AbortController().signal, route: "POST /" });
  expect(held).toMatchObject({ ok: true, limits: {} });
  if (!held.ok) return;
  expect(held.holds()).toEqual([]);
  await held.end();
});

it("refuses a request whose cost has a unit that nobody knows", async () => {
  const { adapter } = openLimits();
  const cost = { token: 5 };
  const about = { signal: new AbortController().signal, route: "POST /", cost };
  await expect(adapter.hold({ tokens: "ada" }, about)).rejects.toThrow('No limit counts "token"');
});

it("refuses an option and a unit that nobody knows, in the words of the core", () => {
  const { adapter } = openLimits();
  const names = ["headers", "refuse"] as const;
  expect(adapter.readOptions({ headers: true }, names, "fastifyLimiter()")).toEqual({
    headers: true,
  });
  expect(() => adapter.readOptions({ header: true }, names, "fastifyLimiter()")).toThrow(
    'fastifyLimiter() has no option "header". It has headers, refuse',
  );
  adapter.checkCost({ tokens: (request: { size: number }) => request.size });
  expect(() => adapter.checkCost({ token: 5 })).toThrow(
    'No limit counts "token". The units are tokens',
  );
  expect(() => adapter.checkCost(5 as never)).toThrow(
    "such as { cost: { tokens: 2 } }, and not as 5",
  );
});

it("knows the kind of each limit, which of them count a unit, and tells what a framework has seen", async () => {
  const { adapter, notices } = openLimits();
  expect(adapter.kinds.get("signIns")).toBe("FAILURES");
  expect([adapter.unit("tokens"), adapter.unit("perUser")]).toEqual(["tokens", undefined]);
  adapter.notice({ code: "NOT_USED", limit: "perUser", message: "no route has it" });
  expect(notices).toEqual([
    {
      code: "NOT_USED",
      limiter: "limits",
      limit: "perUser",
      message: 'limitwell NOT_USED at "perUser": no route has it',
      count: 1,
    },
  ]);
  await pass(MINUTE);
});

describe("all questions of one request, as one call", () => {
  type Names = Readonly<Record<string, string>>;
  type Ask = (who: object, holding?: AdapterOptions["holding"]) => ReturnType<Adapter["hold"]>;
  const plain = () => rate(100, { minutes: 1 });
  const attempts = () => failures(100, { minutes: 1 });
  const letIn = async (asked: ReturnType<Ask>) => {
    const held = await asked;
    if (!held.ok) throw new Error("There was room");
    return held;
  };
  const ways = [
    {
      way: "in one call",
      limit: plain,
      askFor: (ask: Ask, who: Names) => ask({ ...who, model: everyone }),
    },
    ...[
      { way: "after limits that keep what they counted", limit: plain },
      { way: "after limits that got it back", limit: attempts },
    ].map((one) => ({
      ...one,
      askFor: async (ask: Ask, who: Names) => ask({ model: everyone }, [await letIn(ask(who))]),
    })),
    {
      way: "one limit after the other",
      limit: plain,
      askFor: async (ask: Ask, who: Names) => {
        const holding: HeldOpen<string, string, boolean>[] = [];
        for (const [name, caller] of Object.entries(who))
          holding.push(await letIn(ask({ [name]: caller }, holding)));
        return ask({ model: everyone }, holding);
      },
    },
  ];
  const ada = { perUser: "ada", perTeam: "acme" };
  const bob = { perUser: "bob", perTeam: "acme" };
  const cases = [
    {
      about: "a number for each caller",
      shared: { maxWaiting: { perCaller: 2 } },
      asked: [{ perUser: "ada" }, { perUser: "ada" }, { perUser: "ada" }, { perUser: "bob" }],
      begun: [0, 1, 3],
      told: [],
    },
    {
      about: "turns",
      shared: { takeTurns: true },
      asked: [{ perUser: "ada" }, { perUser: "ada" }, { perUser: "bob" }],
      begun: [0, 2, 1],
      told: [],
    },
    {
      about: "two callers and the one who is meant",
      shared: { maxWaiting: { perCaller: 1 }, callerFrom: "perUser" },
      asked: [ada, { ...ada, perTeam: "blue" }, bob],
      begun: [0, 2],
      told: [],
    },
    {
      about: "two callers and nobody knows who is meant",
      shared: { maxWaiting: { perCaller: 1 } },
      asked: [ada, ada, bob],
      begun: [0, 2],
      told: ["CALLER_UNCLEAR"],
    },
    {
      about: "somebody who fills the line",
      shared: {},
      asked: [...Array.from({ length: 10 }, () => ({ perUser: "ada" })), { perUser: "bob" }],
      begun: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      told: ["CALLER_FILLS_LINE"],
    },
  ];

  it.each(ways.flatMap((way) => cases.map((one) => ({ ...way, ...one }))))(
    "knows $about, $way",
    async ({ shared, asked, begun, told, limit, askFor }) => {
      const codes: string[] = [];
      const overLimit = { waitUpTo: { minutes: 1 }, ...shared };
      const limits = defineLimits(
        { perUser: limit(), perTeam: limit(), model: concurrency(1, { overLimit }) },
        { log: ({ code }) => void codes.push(code) },
      );
      const ask: Ask = (who, holding) => {
        const { signal } = new AbortController();
        return adapterOf(limits).hold({ ...who }, { signal, route: "/", holding });
      };
      const work = await letIn(ask({ perUser: skip, perTeam: skip, model: everyone }));
      const order: number[] = [];
      for (const [at, who] of asked.entries()) {
        void askFor(ask, who).then(async (held) => {
          if (!held.ok) return;
          order.push(at);
          await held.end();
        });
        await pass(1);
      }
      await work.end();
      await pass(SECOND);
      expect(order).toEqual(begun);
      expect(codes).toEqual(told);
    },
  );

  function openAttempts(overLimit: object) {
    const messages: string[] = [];
    const wait = { waitUpTo: { minutes: 1 } };
    const limits = defineLimits(
      {
        perUser: rate(100, { minutes: 1 }),
        perTeam: rate(100, { minutes: 1 }),
        reports: concurrency(1, { overLimit: wait }),
        attempts: failures(1, { minutes: 1 }, { overLimit: { ...wait, ...overLimit } }),
      },
      { log: ({ message }) => void messages.push(message) },
    );
    const ask = (who: object, holding: AdapterOptions["holding"] = []) =>
      adapterOf(limits).hold(
        { ...who },
        {
          signal: new AbortController().signal,
          route: "/",
          holding,
        },
      );
    return { ask, messages };
  }

  it("names each limit once in what it tells, also one that is asked twice", async () => {
    const { ask, messages } = openAttempts({ maxWaiting: { perCaller: 1 } });
    const first = await letIn(ask({ perUser: "ada" }));
    await letIn(ask({ perUser: "ada", perTeam: "acme", attempts: everyone }, [first]));
    expect(messages).toEqual([
      expect.stringContaining("different callers at perUser and perTeam,"),
    ]);
  });

  it("knows whose it is also at a shared limit that it asks again, since it gave its attempt back", async () => {
    const { ask } = openAttempts({ takeTurns: true, callerFrom: "perUser" });
    const order: string[] = [];
    const goesOn = async (name: string, asked: ReturnType<Ask>) => {
      const held = await letIn(asked);
      order.push(name);
      await held.end({ failed: false });
    };
    const report = await letIn(ask({ reports: "acme" }));
    const first = await letIn(ask({ perUser: "ada", attempts: everyone }));
    void goesOn("ada, who gave it back", ask({ reports: "acme" }, [first]));
    await pass(1);
    const other = await letIn(ask({ perUser: "cy", attempts: everyone }));
    await report.end();
    await pass(1);
    for (const user of ["ada", "bob"]) {
      void goesOn(user, ask({ perUser: user, attempts: everyone }));
      await pass(1);
    }
    await other.end({ failed: false });
    await pass(SECOND);
    expect(order).toEqual(["ada, who gave it back", "bob", "ada"]);
  });
});
