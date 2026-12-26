import { Redis } from "ioredis";
import type { StoreLimit } from "limitwell/store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bothRates,
  everyKindWithoutPlaces,
  exactRate,
  longQuota,
  openWork,
  quotaUntil,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { type Checked, StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { moveKeys, openStoresOn } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import { openBoth, readStored, type StandingClock, withoutMarks } from "./short-script.ts";

const LATER_MS = 60_000;

const kinds: readonly { what: string; create: (now: number) => StoreLimit }[] = [
  ...everyKindWithoutPlaces(10, HOUR_MS).map(({ what, limit }) => ({ what, create: () => limit })),
  {
    what: "a quota whose period is over by then",
    create: (now) => quotaUntil(now + LATER_MS / 2, 10, { key: "short-quota" }),
  },
];

/**
 * What a mark says, whichever script wrote it: Lua prints a number with 17 digits, and JavaScript with as few as it needs.
 * So "1798020458909.8391" and "1798020458909.839" are the same moment.
 */
const readMark = ({ mark }: { readonly mark: string }) =>
  mark.split(":").map((part) => Number(part) || part);

describe.each(programs)("a simple check that arrives again in $name", (program) => {
  let server: RedisServer;
  let client: Redis;
  beforeAll(async () => {
    server = await startServer(program);
    client = new Redis(server.socket);
  });
  afterAll(async () => {
    client.disconnect();
    await server.close();
  });

  const UNIT_MS = HOUR_MS / 10;
  /** What is left for both when a caller had used so much, asked twice, and left so many milliseconds later. */
  const leaveAfter = async (limit: StoreLimit, used: number, ms: number) => {
    const clock: StandingClock = { now: 1_800_000_000_000 };
    const { large, openOurs } = openBoth(client, clock);
    const processes = [openOurs(), large];
    const start = clock.now;
    const left = [];
    for (const process of processes) {
      clock.now = start;
      for (let i = 0; i < used; i++) await process.check(limit);
      const again = await process.repeatCheck(await process.check([limit, openWork(3)]));
      expect(again.limits.map(({ charged }) => charged)).toEqual([true, true]);
      clock.now += ms;
      await process.check(limit);
      await process.finish(again, 0, 0);
      left.push(await process.left(limit));
      expect(await process.left(openWork(3))).toBe(3);
    }
    return left as [ours: number, large: number];
  };

  it.each(bothRates(10, HOUR_MS))(
    "is given back as by the large script, whenever its caller leaves: $what",
    async ({ limit }) => {
      for (const used of [0, 1, 5])
        for (const units of [0, 0.5, 1, 2, 5, 6, 9]) {
          const [ours, large] = await leaveAfter(limit, used, units * UNIT_MS);
          expect(ours, `${used} used before, ${units} drained`).toBe(large);
        }
    },
  );

  const kinds = {
    pace: rateAtPace(10, HOUR_MS, { key: "pace" }),
    exact: exactRate(10, HOUR_MS, { key: "exact" }),
    open: openWork(10, { key: "open" }),
  };
  const orders = [
    [kinds.pace, kinds.exact],
    [kinds.exact, kinds.pace],
    [kinds.open, kinds.pace],
    [kinds.pace, kinds.open],
    [kinds.open, kinds.exact],
    [kinds.exact, kinds.open],
    [kinds.open, kinds.pace, kinds.exact],
    [kinds.open, kinds.exact, kinds.pace],
    [kinds.pace, kinds.open, kinds.exact],
    [kinds.pace, kinds.exact, kinds.open],
    [kinds.exact, kinds.open, kinds.pace],
    [kinds.exact, kinds.pace, kinds.open],
  ];
  const fates = [
    { fate: "ends", costs: [[]] },
    { fate: "is given up", costs: [[0, 0, 0]] },
    { fate: "costs more", costs: [[4, 4, 4]] },
    {
      fate: "costs more than is allowed, and then less",
      costs: [
        [14, 14, 14],
        [2, 2, 2],
      ],
    },
  ];
  it.each(
    orders.flatMap((limits) =>
      fates.flatMap((fate) =>
        [false, true].map((isLate) => {
          const what = limits.map(({ key }) => key).join(", ");
          return { ...fate, limits, isLate, what: isLate ? `${what}, after its deadline` : what };
        }),
      ),
    ),
  )(
    "leaves the same behind as with the large script when it $fate: $what",
    async ({ limits, costs, isLate }) => {
      const clock: StandingClock = { now: 1_800_000_000_000.123 };
      const { app, largeApp, large, late, openOurs } = openBoth(client, clock);
      const processes = [openOurs(), large];
      const start = clock.now;
      const told = [];
      for (const process of processes) {
        clock.now = start;
        await process.check(limits);
        const first = await process.check(limits);
        clock.now += 5000;
        await process.check(limits);
        late.isOn = isLate;
        const again = await process.repeatCheck(first);
        late.isOn = false;
        for (const cost of costs) await process.finish(again, ...cost);
        told.push(withoutMarks(await process.check(limits)));
      }
      expect(told[0]).toEqual(told[1]);
      const [stored, storedByLarge] = await Promise.all(
        [app, largeApp].map((name) => readStored(client, name, clock.now, limits)),
      );
      expect(stored).not.toEqual([]);
      expect(stored).toEqual(storedByLarge);
    },
  );

  /** Our store with both scripts and with the large ones alone, and the time that passes for both, also for their keys. */
  const openPair = () => {
    const clock: StandingClock = { now: 1_800_000_000_000 };
    const { app, largeApp, large, openOurs } = openBoth(client, clock);
    const pass = async (ms: number) => {
      clock.now += ms;
      for (const name of [app, largeApp]) await moveKeys(client, name, ms);
    };
    return { processes: [openOurs(), large], pass };
  };

  it.each([
    { seconds: 0, units: 1 },
    { seconds: 18, units: 1 },
    { seconds: 36, units: 1 },
    { seconds: 50 * 36, units: 1 },
    { seconds: 51 * 36, units: 0 },
  ])(
    "gives back $units at a pace of 100 an hour when 50 were used before and its caller leaves after $seconds s",
    async ({ seconds, units }) => {
      const limit = rateAtPace(100, HOUR_MS);
      const { processes, pass } = openPair();
      const works = [];
      for (const process of processes) {
        for (let i = 0; i < 50; i++) await process.check(limit);
        const asked = [limit, openWork(3)];
        works.push(await process.repeatCheck(await process.check(asked, HOUR_MS), HOUR_MS));
      }
      await pass(seconds * 1000);
      for (const [i, process] of processes.entries()) {
        await process.check(limit);
        const before = await process.inspect(limit);
        await process.finish(works[i] as Checked, 0, 0);
        const after = await process.inspect(limit);
        expect((before.fullAgainMs - after.fullAgainMs) / 36_000).toBeCloseTo(units, 3);
      }
    },
  );

  it.each([
    { seconds: 29, units: 0 },
    { seconds: 32, units: 0 },
    { seconds: 119, units: 0 },
    { seconds: 122, units: 1 },
  ])(
    "is charged $units again after $seconds s beside a rate, when its place lasted 30 s",
    async ({ seconds, units }) => {
      const limits = [exactRate(5, HOUR_MS), rateAtPace(5, HOUR_MS, { key: "pace" }), openWork(5)];
      const { processes, pass } = openPair();
      const firsts: Checked[] = [];
      for (const process of processes) firsts.push(await process.check(limits, 30_000));
      await pass(seconds * 1000);
      for (const [i, process] of processes.entries()) {
        const before = await process.inspectAll(limits);
        const again = await process.repeatCheck(firsts[i] as Checked, 30_000);
        expect(again.admitted).toBe(true);
        const after = await process.inspectAll(limits);
        const charged = before.map(({ left }, at) => left - (after[at]?.left ?? 0));
        expect(charged).toEqual(limits.map(() => units));
      }
    },
  );

  it("is counted once at two limits of open work when it has ended at one of them", async () => {
    const limits = [openWork(3), openWork(3, { key: "other" })];
    const { processes } = openPair();
    for (const process of processes) {
      const first = await process.check(limits);
      const [part] = first.charged;
      await process.finish({ ...first, charged: part === undefined ? [] : [part] });
      const again = await process.repeatCheck(first);
      expect(again.admitted).toBe(true);
      await process.finish(again);
      expect((await process.inspectAll(limits)).map(({ left }) => left)).toEqual([3, 3]);
      expect((await process.check(limits)).limits.map(({ left }) => left)).toEqual([2, 2]);
    }
  });

  it("takes a place again when it is a single limit on open work, comes after more than 31 s, and its place lasted 30 s", async () => {
    const limit = openWork(5);
    const { processes, pass } = openPair();
    const readLeft = () => Promise.all(processes.map((process) => process.left(limit)));
    const firsts: Checked[] = [];
    for (const process of processes) firsts.push(await process.check(limit, 30_000));
    const repeat = async () => {
      for (const [i, process] of processes.entries())
        await process.repeatCheck(firsts[i] as Checked, 30_000);
    };
    await pass(30_500);
    await repeat();
    expect(await readLeft()).toEqual([5, 5]);
    await pass(1500);
    await repeat();
    // The large script remembers the call for two minutes. Nobody ends the place that the short one gives.
    expect(await readLeft()).toEqual([4, 5]);
    await pass(29_900);
    expect(await readLeft()).toEqual([4, 5]);
    await pass(200);
    expect(await readLeft()).toEqual([5, 5]);
  });
});

describe.each(programs)("a check that arrives again in $name", (program) => {
  let server: RedisServer;
  let opened: Awaited<ReturnType<ReturnType<typeof openStoresOn>>>;
  let process: StoreProcess;
  beforeAll(async () => {
    server = await startServer(program);
    opened = await openStoresOn(() => server)(1);
    const [store] = opened.stores;
    if (store === undefined) throw new Error("no store was opened");
    process = new StoreProcess(store, "test", new TestClock(opened.moveClock));
  });
  afterAll(async () => {
    await opened.close?.();
    await server.close();
  });

  it.each(kinds.flatMap((kind) => [1, 2].map((units) => ({ ...kind, units }))))(
    "gets the marks of the first time: $what, $units at once",
    async ({ create, units }) => {
      const limit = create((await process.readClock()).time);
      const first = await process.check({ ...limit, units });
      await process.check(limit);
      await opened.moveClock?.(LATER_MS);
      const again = await process.repeatCheck(first);
      expect(again.charged.map(readMark)).toEqual(first.charged.map(readMark));
    },
  );

  it("gets them also at a quota whose count began before the clock went back, and after a reset", async () => {
    const limit = longQuota(500, { key: "clock-went-back" });
    await process.check(limit);
    await opened.moveClock?.(-HOUR_MS / 2);
    const first = await process.check({ ...limit, units: 300 });
    expect((await process.repeatCheck(first)).first.mark).toBe(first.first.mark);
    await process.reset(limit);
    await opened.moveClock?.(LATER_MS);
    await process.check(limit);
    expect((await process.repeatCheck(first)).first.mark).toBe(first.first.mark);
    // What the reset has forgotten can't be given back, or it would come off the next one's charge.
    await process.finish(first, 0);
    expect(await process.left(limit)).toBe(499);
    await opened.moveClock?.(HOUR_MS / 2 - LATER_MS);
  });
});
