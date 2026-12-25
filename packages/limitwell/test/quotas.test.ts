import { describe, expect, it, vi } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import {
  concurrency,
  defineLimits,
  Every,
  type Notice,
  quota,
  rate,
  StoreDown,
} from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { DAY, follow, HOUR, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { countAllowed, openProcesses } from "./processes.ts";

moveTimeByHand();

const quiet = { log: () => undefined };
/** The tests begin with the year. */
const JANUARY = 31 * DAY;

describe("a quota", () => {
  it("is there again when its month ends, which a refusal says without a timer that waits for it", async () => {
    const limits = defineLimits({ month: quota(3, Every.MONTH) }, quiet);
    await pass(10 * DAY);
    expect(await countAllowed(3, () => limits.take({ month: "ada" }))).toBe(3);
    const timers = vi.getTimerCount();
    const refused = await limits.take({ month: "ada" });
    expect(refused).toMatchObject({
      ok: false,
      reason: "OVER_LIMIT",
      limit: "month",
      canRetry: true,
      retryAfterMs: JANUARY - 10 * DAY + 1,
      limits: { month: { size: 3, left: 0, fullAgainMs: JANUARY - 10 * DAY } },
    });
    expect(vi.getTimerCount()).toBe(timers);
    vi.setSystemTime(Date.now() + JANUARY - 10 * DAY - 1);
    expect((await limits.take({ month: "ada" })).ok).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect(await countAllowed(5, () => limits.take({ month: "ada" }))).toBe(3);
  });

  it("begins anew month after month, for as long as an app runs", async () => {
    const limits = defineLimits({ month: quota(2, Every.MONTH) }, quiet);
    const allowed: number[] = [];
    for (let month = 0; month < 14; month++) {
      vi.setSystemTime(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 15));
      allowed.push(await countAllowed(3, () => limits.take({ month: "ada" })));
    }
    expect(allowed).toEqual(Array(14).fill(2));
  });

  it("begins at midnight of its time zone, and is a count of its own there, and for each length", async () => {
    const store = new BreakableStore();
    const timeZone = "Asia/Kathmandu";
    const inUtc = quota(1, Every.DAY);
    const createWith = (own: typeof inUtc) =>
      defineLimits({ own }, { store: store.forOtherProcess(), ...quiet });
    for (const [own, endsAfterMs] of [
      [inUtc, 24 * HOUR],
      [quota(1, Every.DAY, { timeZone }), 18.25 * HOUR],
      [quota(1, Every.WEEK, { timeZone }), 3 * DAY + 18.25 * HOUR],
    ] as const) {
      const { take } = createWith(own);
      expect((await take({ own: "ada" })).ok).toBe(true);
      expect(await take({ own: "ada" })).toMatchObject({ retryAfterMs: endsAfterMs + 1 });
    }
  });

  it("goes on with the same count when the plan of a caller changes", async () => {
    const limits = defineLimits({ month: quota({ free: 5, pro: 20 }, Every.MONTH) }, quiet);
    const takeWith = (plan: "free" | "pro") => () => limits.take({ month: { id: "ada", plan } });
    expect(await countAllowed(9, takeWith("free"))).toBe(5);
    expect(await countAllowed(30, takeWith("pro"))).toBe(15);
    expect((await takeWith("free")()).ok).toBe(false);
  });

  it("holds the estimate while work runs, and then counts what it cost", async () => {
    const limits = defineLimits({ money: quota(500, Every.MONTH, { counts: "cents" }) }, quiet);
    const left = async () => (await limits.inspect({ money: "ada" })).money?.left;
    const held = await limits.hold({ money: "ada" }, { cost: { cents: 100 } });
    if (!held.ok) throw new Error("There was room");
    expect(await left()).toBe(400);
    held.setCost({ cents: 120 });
    await held.end();
    expect(await left()).toBe(380);
    await limits.run({ money: "ada" }, (work) => work.setCost({ cents: 7 }), {
      cost: { cents: 300 },
    });
    expect(await left()).toBe(373);
    vi.setSystemTime(Date.now() + JANUARY);
    held.setCost({ cents: 500 });
    await pass(0);
    expect(await left()).toBe(500);
  });

  it("refuses at once, also where open work beside it lets requests wait", async () => {
    const limits = defineLimits(
      {
        month: quota(1, Every.MONTH),
        open: concurrency(1, { overLimit: { waitUpTo: { seconds: 5 } } }),
      },
      quiet,
    );
    await limits.hold({ open: "ada", month: "ada" });
    const asked = follow(limits.hold({ open: "ada", month: "ada" }));
    await pass(0);
    expect(asked.answer).toMatchObject({ ok: false, limit: "month" });
  });

  it("can be reset, and can't be paused", async () => {
    const limits = defineLimits({ month: quota(1, Every.MONTH) }, quiet);
    void (await limits.take({ month: "ada" })).ok;
    expect(await limits.reset({ month: "ada" })).toBe(true);
    expect((await limits.take({ month: "ada" })).ok).toBe(true);
    const pause = limits.pause as (who: object, time: object) => Promise<void>;
    await expect(pause({ month: "ada" }, { seconds: 1 })).rejects.toThrow('"month" is not a rate');
  });

  it("lets a smaller cost in after a larger one was refused", async () => {
    const { here } = openProcesses({ money: quota(500, Every.MONTH, { counts: "cents" }) });
    const take = (cents: number) => here.take({ money: "ada" }, { cost: { cents } });
    const answers = [];
    for (const cents of [400, 200, 100]) answers.push((await take(cents)).ok);
    expect(answers).toEqual([true, false, true]);
  });

  it("costs the store one check a second for a caller who has used it up", async () => {
    const { store, here } = openProcesses({ month: quota(1, Every.MONTH) });
    void (await here.take({ month: "ada" })).ok;
    expect(await countAllowed(100, () => here.take({ month: "ada" }))).toBe(0);
    expect(store.calls).toHaveLength(2);
  });
});

interface Customer {
  readonly id: string;
  readonly paidSince: Date | string;
}

describe("a quota that begins on a day of the caller", () => {
  function openMonth(size: number, timeZone = "UTC") {
    const store = new BreakableStore();
    const notices: Notice[] = [];
    const limits = defineLimits(
      {
        month: quota(size, Every.MONTH, {
          begins: (who: Customer) => who.paidSince,
          counts: "cents",
          timeZone,
        }),
      },
      { store, log: (notice) => void notices.push(notice) },
    );
    const take = (paidSince: unknown, id = "ada") =>
      limits.take({ month: { id, paidSince: paidSince as Date } }, { cost: { cents: 1 } });
    return { store, notices, limits, take };
  }

  it("is there again on that day, for each caller on their own", async () => {
    const { take, notices } = openMonth(1);
    const customers = [
      ["ada", new Date("2025-03-10T15:00:00Z"), 9],
      ["bob", "2024-02-29", 28],
      // Only a text can say a day before 1971.
      ["cy", "1952-03-05", 4],
      ["dan", new Date("1971-01-01T00:00:00Z"), 31],
      ["eve", new Date("9999-12-31T00:00:00Z"), 30],
    ] as const;
    for (const [id, paidSince, days] of customers) {
      expect((await take(paidSince, id)).ok).toBe(true);
      expect(await take(paidSince, id)).toMatchObject({ retryAfterMs: days * DAY + 1 });
    }
    vi.setSystemTime(Date.now() + 9 * DAY);
    const answers = await Promise.all(customers.map(([id, paidSince]) => take(paidSince, id)));
    expect(answers.map(({ ok }) => ok)).toEqual([true, false, true, false, false]);
    expect(notices).toEqual([]);
  });

  it("begins at midnight of its time zone, however the app writes the day", async () => {
    const { take, store } = openMonth(5, "Europe/Berlin");
    const ways = [
      "2025-02-01",
      new Date("2025-01-31T23:30:00Z"),
      "2025-01-31T23:00:00.000Z",
      "2025-02-01T23:59+01:00",
      "2025-01-31T18:00:00-05:00",
    ];
    for (const paidSince of ways) expect((await take(paidSince)).ok).toBe(true);
    for (const paidSince of ways) expect((await take(paidSince)).ok).toBe(false);
    expect(new Set(store.checks.map(({ limits: [limit] }) => limit?.key)).size).toBe(1);
  });

  it("has a count for each day of the month, and one for all dates with the same day", async () => {
    const { limits, take } = openMonth(100);
    const leftSince = (...dates: readonly string[]) =>
      Promise.all(
        dates.map(async (paidSince) => {
          const { month } = await limits.inspect({ month: { id: "ada", paidSince } });
          return month?.left;
        }),
      );
    const held = await limits.hold(
      { month: { id: "ada", paidSince: "2024-12-30" } },
      { cost: { cents: 100 } },
    );
    if (!held.ok) throw new Error("There was room");
    // As the start of the current period of a contract does it.
    expect((await take("2025-01-30")).ok).toBe(false);
    expect((await take("2024-12-31")).ok).toBe(true);
    // Work that is under way pays where it was let in.
    held.setCost({ cents: 40 });
    await held.end();
    expect(await leftSince("2024-12-30", "2025-01-30", "2024-12-31")).toEqual([60, 60, 99]);
    expect(await limits.reset({ month: { id: "ada", paidSince: "2025-01-30" } })).toBe(true);
    expect(await leftSince("2024-12-30", "2024-12-31")).toEqual([100, 99]);
  });

  /** The key of a quota for everybody, whose month begins on the 1st. */
  async function usualKey() {
    const store = new BreakableStore();
    const month = quota(1, Every.MONTH, { counts: "cents" });
    const { take } = defineLimits({ month }, { store, ...quiet });
    void (await take({ month: "ada" }, { cost: { cents: 1 } })).ok;
    return store.checks[0]?.limits[0]?.key;
  }

  const useDate = 'Write a Date, or a day such as "2026-01-31"';
  const useMilliseconds =
    "It was made from seconds, which have to be multiplied by 1000, or from an empty field";
  it.each<[string, unknown, string, string]>([
    ["is missing", undefined, "undefined", useDate],
    ["is null", null, "null", useDate],
    ["is a number", 1_767_225_600_000, "1767225600000", useDate],
    ["is no date", new Date("soon"), "an invalid Date", useDate],
    ["doesn't exist", "2025-02-30", '"2025-02-30"', useDate],
    ["is no month", "2025-13-01T00:00Z", '"2025-13-01T00:00Z"', useDate],
    ["is written in another way", "31.01.2025", '"31.01.2025"', useDate],
    ["is local time", "2025-01-31T10:00:00", '"2025-01-31T10:00:00"', useDate],
    ["is two days", "2025-01-31/2025-02-28", '"2025-01-31/2025-02-28"', useDate],
    ["has an offset without a colon", "2025-01-31T10:00+0100", '"2025-01-31T10:00+0100"', useDate],
    ["comes later", Promise.resolve("2025-01-31"), "a promise", useDate],
    ["was made from null", new Date(null as never), "1970-01-01", useMilliseconds],
    ["was made from seconds", new Date(1_767_225_600), "1970-01-21", useMilliseconds],
    ["was that and is a text", "1970-01-21T10:53:45.600Z", "1970-01-21", useMilliseconds],
    ["is the last of 1970", new Date("1970-12-31T23:59:59.999Z"), "1970-12-31", useMilliseconds],
    ["is empty in Go", new Date("0001-01-01T00:00:00Z"), "0001-01-01", useDate],
    ["is in the year 10000", new Date(Date.UTC(10_000, 0, 1)), "+010000-01-01", useDate],
  ])("begins on the 1st, and says so, for a date that %s", async (_, date, shown, advice) => {
    const { take, notices, store, limits } = openMonth(1);
    expect((await take(date)).ok).toBe(true);
    expect(await take(date)).toMatchObject({ retryAfterMs: JANUARY + 1 });
    expect(store.checks[0]?.limits[0]?.key).toBe(await usualKey());
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ code: "BEGINS_UNUSABLE", limit: "month" });
    expect(notices[0]?.message).toContain(
      `begins came out as ${shown}, so this quota begins on the 1st. ${advice}`,
    );
    await pass(HOUR);
    await limits.inspect({ month: { id: "ada", paidSince: date as Date } });
    expect(notices.at(-1)).toMatchObject({ code: "BEGINS_UNUSABLE", count: 2 });
  });

  it.each([
    [Every.WEEK, "on Monday", 4],
    [Every.MONTH, "on the 1st", 31],
    [Every.YEAR, "on January 1st", 365],
  ])("begins as usual when the function throws: %s", async (every, day, days) => {
    const error = new Error("no database");
    const notices: Notice[] = [];
    const begins = (): Date => {
      throw error;
    };
    const limits = defineLimits(
      { own: quota(1, every, { begins }) },
      { store: new BreakableStore(), log: (notice) => void notices.push(notice) },
    );
    const route = "GET /orders";
    const ask = () =>
      adapterOf(limits).hold({ own: "ada" }, { signal: new AbortController().signal, route });
    expect((await ask()).ok).toBe(true);
    expect(await ask()).toMatchObject({ retryAfterMs: days * DAY + 1 });
    expect(notices).toMatchObject([{ code: "BEGINS_UNUSABLE", limit: "own", route, error }]);
    expect(notices[0]?.message).toContain(
      `the function for begins threw, so this quota begins ${day}: no database`,
    );
  });

  it("asks for no day when nobody is named", async () => {
    const begins = vi.fn((who: Customer) => who.paidSince);
    const codes: string[] = [];
    const { take } = defineLimits(
      { month: quota(1, Every.MONTH, { begins }) },
      { store: new BreakableStore(), log: ({ code }) => void codes.push(code) },
    );
    expect((await take({ month: undefined as unknown as Customer })).ok).toBe(true);
    expect(begins).not.toHaveBeenCalled();
    expect(codes).toEqual(["CALLER_MISSING"]);
  });
});

describe("a quota while the store is away", () => {
  it("goes on from what this process saw last, and from all of it for others", async () => {
    const { store, here, elsewhere } = openProcesses({ month: quota(10, Every.MONTH) });
    // A process that has run for long: its own time and the date are far apart.
    await pass(20 * DAY);
    await countAllowed(4, () => here.take({ month: "ada" }));
    await countAllowed(4, () => elsewhere.take({ month: "ada" }));
    void (await here.take({ month: "ada" })).ok;
    store.network = Network.NO_CONNECTION;
    expect(await countAllowed(9, () => here.take({ month: "ada" }))).toBe(1);
    expect(await countAllowed(20, () => here.take({ month: "bob" }))).toBe(10);
    // The other one saw 8.
    expect(await countAllowed(9, () => elsewhere.take({ month: "ada" }))).toBe(2);
    vi.setSystemTime(Date.now() + JANUARY);
    expect(await countAllowed(20, () => here.take({ month: "ada" }))).toBe(10);
  });

  it("holds what the store says again when that is back, and not what passed meanwhile", async () => {
    const { store, here } = openProcesses({ month: quota(10, Every.MONTH) });
    await countAllowed(3, () => here.take({ month: "ada" }));
    store.network = Network.NO_CONNECTION;
    await countAllowed(5, () => here.take({ month: "ada" }));
    store.network = Network.UP;
    await pass(5 * SECOND);
    void (await here.take({ month: "bob" })).ok;
    await pass(10);
    expect(await here.take({ month: "ada" })).toMatchObject({ limits: { month: { left: 6 } } });
    store.network = Network.NO_CONNECTION;
    expect(await countAllowed(20, () => here.take({ month: "ada" }))).toBe(6);
  });

  it.each([
    ["a number of its own begins at nothing", { countInProcess: 3 }, 3],
    ["REFUSE lets nobody in", StoreDown.REFUSE, 0],
    ["ALLOW lets everybody in", StoreDown.ALLOW, 20],
  ])("does what its setting says: %s", async (_, whenStoreDown, allowed) => {
    const { store, here } = openProcesses({ month: quota(10, Every.MONTH, { whenStoreDown }) });
    await countAllowed(9, () => here.take({ month: "ada" }));
    store.network = Network.NO_CONNECTION;
    expect(await countAllowed(20, () => here.take({ month: "ada" }))).toBe(allowed);
  });

  it.each([
    ["when the work ended", false],
    ["after the work had ended", true],
  ])("goes on from the real cost, which was known %s", async (_, isLate) => {
    const { store, here } = openProcesses({ money: quota(500, Every.MONTH, { counts: "cents" }) });
    const held = await here.hold({ money: "ada" }, { cost: { cents: 5 } });
    if (!held.ok) throw new Error("There was room");
    if (isLate) await held.end();
    held.setCost({ cents: 490 });
    await held.end();
    await pass(0);
    store.network = Network.NO_CONNECTION;
    const takeOne = () => here.take({ money: "ada" }, { cost: { cents: 1 } });
    expect(await countAllowed(20, takeOne)).toBe(10);
  });

  it.each([
    ["before", false],
    ["while the store was away", true],
  ])("goes on from the real cost of work that ended meanwhile, and began %s", async (_, isAway) => {
    const { store, here } = openProcesses({ money: quota(500, Every.MONTH, { counts: "cents" }) });
    if (isAway) store.network = Network.NO_CONNECTION;
    const held = await here.hold({ money: "ada" }, { cost: { cents: 400 } });
    if (!held.ok) throw new Error("There was room");
    store.network = Network.NO_CONNECTION;
    held.setCost({ cents: 100 });
    await held.end();
    const takeHundred = () => here.take({ money: "ada" }, { cost: { cents: 100 } });
    expect(await countAllowed(9, takeHundred)).toBe(4);
  });

  it("knows how much is used beyond the size, also after a refusal, which only says that nothing is left", async () => {
    const plans = { free: 100, pro: 500 };
    const { store, here } = openProcesses({
      money: quota(plans, Every.MONTH, { counts: "cents" }),
    });
    const ask = (plan: "free" | "pro", cents: number) =>
      [{ money: { id: "ada", plan } }, { cost: { cents } }] as const;
    const held = await here.hold(...ask("pro", 300));
    const other = await here.hold(...ask("pro", 200));
    if (!held.ok || !other.ok) throw new Error("Both fit");
    other.setCost({ cents: 500 });
    await other.end();
    for (const plan of ["free", "pro"] as const)
      expect((await here.take(...ask(plan, 100))).ok).toBe(false);
    held.setCost({ cents: 100 });
    await held.end();
    store.network = Network.NO_CONNECTION;
    expect(await countAllowed(9, () => here.take(...ask("pro", 100)))).toBe(0);
  });

  it("tells the store of the end of work also when the clock of this process went back by days", async () => {
    const limits = { money: quota(500, Every.DAY, { counts: "cents" }), open: concurrency(1) };
    const { here, elsewhere } = openProcesses(limits);
    const held = await here.hold({ money: "ada", open: "ada" }, { cost: { cents: 300 } });
    if (!held.ok) throw new Error("It fits");
    vi.setSystemTime(Date.now() - 3 * DAY);
    held.setCost({ cents: 7 });
    await expect(held.end()).resolves.toBeUndefined();
    expect(await elsewhere.inspect({ open: "ada" })).toMatchObject({ open: { left: 1 } });
  });

  it("gives nothing of the store's back to a number of its own", async () => {
    const whenStoreDown = { countInProcess: 100 };
    const money = quota(500, Every.MONTH, { counts: "cents", whenStoreDown });
    // The other one goes on from what the store said last.
    const { store, here } = openProcesses({ money, month: quota(1, Every.MONTH) });
    const held = await here.hold({ money: "ada" }, { cost: { cents: 100 } });
    if (!held.ok) throw new Error("There was room");
    store.network = Network.NO_CONNECTION;
    const takeTwenty = () => here.take({ money: "ada" }, { cost: { cents: 20 } });
    expect(await countAllowed(3, takeTwenty)).toBe(3);
    held.setCost({ cents: 0 });
    await held.end();
    expect(await countAllowed(9, takeTwenty)).toBe(2);
  });

  it("gives nothing back that was only counted here, once the store has said what it counts", async () => {
    const { store, here } = openProcesses({ money: quota(500, Every.MONTH, { counts: "cents" }) });
    const takeHundred = () => here.take({ money: "ada" }, { cost: { cents: 100 } });
    await countAllowed(1, takeHundred);
    store.network = Network.NO_CONNECTION;
    const held = await here.hold({ money: "ada" }, { cost: { cents: 100 } });
    if (!held.ok) throw new Error("There was room");
    store.network = Network.UP;
    await pass(5 * SECOND);
    void (await here.take({ money: "bob" }, { cost: { cents: 1 } })).ok;
    await pass(10);
    expect(await countAllowed(1, takeHundred)).toBe(1);
    held.setCost({ cents: 0 });
    await held.end();
    store.network = Network.NO_CONNECTION;
    expect(await countAllowed(9, takeHundred)).toBe(3);
  });

  it("doesn't take the cost of an earlier month for one of this month", async () => {
    const { store, here } = openProcesses({ money: quota(500, Every.MONTH, { counts: "cents" }) });
    const held = await here.hold({ money: "ada" }, { cost: { cents: 5 } });
    if (!held.ok) throw new Error("There was room");
    vi.setSystemTime(Date.now() + JANUARY);
    void (await here.take({ money: "ada" }, { cost: { cents: 100 } })).ok;
    held.setCost({ cents: 400 });
    await held.end();
    store.network = Network.NO_CONNECTION;
    const takeHundred = () => here.take({ money: "ada" }, { cost: { cents: 100 } });
    expect(await countAllowed(9, takeHundred)).toBe(4);
  });

  it("isn't used up by a reset that another process did", async () => {
    const { store, here, elsewhere } = openProcesses({ month: quota(2, Every.MONTH) });
    await countAllowed(3, () => here.take({ month: "ada" }));
    await elsewhere.reset({ month: "ada" });
    await pass(SECOND);
    expect((await here.take({ month: "ada" })).ok).toBe(true);
    store.network = Network.NO_CONNECTION;
    expect(await countAllowed(9, () => here.take({ month: "ada" }))).toBe(1);
  });

  it.each([
    ["while the work runs", 0, false, 493],
    ["after the work has ended", 500, false, 493],
    ["for work that was never started", 0, true, 500],
  ])(
    "counts the real cost where the store's answer came too late, %s",
    async (_, lateMs, isCancelled, left) => {
      const { store, here, elsewhere } = openProcesses({
        money: quota(500, Every.MONTH, { counts: "cents" }),
        // This process doesn't count it at all while the store is away.
        open: quota(500, Every.DAY, { counts: "cents", whenStoreDown: StoreDown.ALLOW }),
      });
      store.answersAfterMs = store.deadlineMs + 100 + lateMs;
      const who = { money: "ada", open: "ada" };
      const options = {
        cost: { cents: 300 },
        signal: new AbortController().signal,
        route: "GET /",
      };
      const asked = follow(adapterOf(here).hold(who, options));
      await pass(store.deadlineMs + 200);
      store.answersAfterMs = 0;
      const held = asked.answer;
      if (!held?.ok) throw new Error("It is let in");
      held.setCost({ cents: 7 });
      await (isCancelled ? held.cancel() : held.end());
      await pass(SECOND);
      expect(await elsewhere.inspect(who)).toMatchObject({ money: { left }, open: { left } });
      // Here it is counted once.
      store.network = Network.NO_CONNECTION;
      const takeOne = () => here.take({ money: "ada" }, { cost: { cents: 1 } });
      expect(await countAllowed(501, takeOne)).toBe(left);
    },
  );

  it("counts nothing for who was refused because the store stood still", async () => {
    const whenStoreDown = StoreDown.REFUSE;
    const limits = { month: quota(5, Every.MONTH, { whenStoreDown }) };
    const { store, here, elsewhere } = openProcesses(limits);
    store.answersAfterMs = store.deadlineMs + 100;
    const asked = Array.from({ length: 4 }, () => follow(here.take({ month: "ada" })));
    await pass(store.deadlineMs + 2);
    for (const { answer } of asked) expect(answer).toMatchObject({ reason: "STORE_DOWN" });
    await pass(2 * store.deadlineMs + 200);
    store.answersAfterMs = 0;
    expect((await elsewhere.inspect({ month: "ada" })).month?.left).toBe(5);
  });
});

it("tells a store that a limit has no periods and no block, also in the question whether it is back", async () => {
  const { store, here } = openProcesses({ perUser: rate(9, { hours: 1 }), open: concurrency(9) });
  for (const network of [Network.UP, Network.NO_CONNECTION, Network.UP]) {
    store.network = network;
    void (await here.hold({ perUser: "ada", open: "ada" })).ok;
    await pass(2 * SECOND);
  }
  const asked = store.checks.flatMap(({ limits }) => limits);
  expect(new Set(asked.map(({ name }) => name))).toEqual(new Set(["perUser", "open", "question"]));
  for (const limit of asked) expect(limit).toMatchObject({ periods: undefined, block: undefined });
});
