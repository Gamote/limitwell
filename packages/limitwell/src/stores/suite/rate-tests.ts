import { groupLength } from "../../claims/store-limit.js";
import { LimitKind } from "../../limits/limit.js";
import type { StoreLimit } from "../store.js";
import { expectBetween, expectSame, expectTrue } from "./expect.js";
import { type Charge, charge, countAtPace, countUse, expectNoPeriodOver } from "./expected-use.js";
import {
  bothRates,
  everyCountOverTime,
  exactRate,
  millisecondsPerUnit,
  type NamedLimit,
  rateAtPace,
} from "./limits.js";
import { createRandom } from "./random.js";
import { atOnce, type Checked, type StoreProcess } from "./store-process.js";
import { defineStoreTest, Need } from "./store-test.js";
import {
  answeredWithin,
  DAY_MS,
  expectInTime,
  ROUNDED_UP_MS,
  type Span,
  type TestClock,
  timeLeft,
  waitInRealTime,
} from "./time.js";

export const rateTests = [
  defineStoreTest({
    name: "callers who ask without a pause get what the limit allows in any one period, and not less",
    test: async ({ processes, clock }) => {
      const limits: NamedLimit[] = [
        { what: "10 in 300 ms, counted exactly", limit: exactRate(10, 300) },
        { what: "20 in 300 ms at a pace, burst 5", limit: rateAtPace(20, 300, { burst: 5 }) },
      ];
      await clock.runAll(limits, (named) => askWithoutPause(clock, processes, named, 1200));
    },
  }),

  defineStoreTest({
    name: "whoever never stops asking gets at least 99 % of a large limit, and never more than it in any one period",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes, clock }) => {
      const size = 128;
      // So long that it makes no difference when a busy computer asks some minutes late.
      const periodMs = 366 * DAY_MS;
      const limit = exactRate(size, periodMs, { groupMs: groupLength(size, periodMs) });
      const charges = await neverStopAsking(clock, processes, limit, 4 * size);
      const what = `${size} in a year, counted exactly`;
      expectNoPeriodOver(limit, charges, what);
      // In the first year they come as the test spreads them, and from then on as soon as there is room.
      const years = charges.slice(size, 3 * size).map(({ sentAt }, i) => {
        return (charges[i + 2 * size]?.sentAt ?? Number.POSITIVE_INFINITY) - sentAt;
      });
      const share = periodMs / Math.max(...years);
      const message = `${what}: whoever never stopped asking got ${(100 * share).toFixed(2)} % of it in the worst year, and not 99 %. A charge may count for less than \`groupMs\` longer than the period`;
      expectTrue(share >= 0.99, message);
    },
  }),

  defineStoreTest({
    name: "whoever has room is never refused, however unevenly the requests come",
    test: async ({ processes: [one, two], clock }) => {
      const limits: NamedLimit[] = [
        { what: "100 in 1 s at a pace, burst 3", limit: rateAtPace(100, 1000, { burst: 3 }) },
        { what: "7 in 100 ms at a pace, burst 2", limit: rateAtPace(7, 100, { burst: 2 }) },
        { what: "300 in 1 s at a pace, burst 4", limit: rateAtPace(300, 1000, { burst: 4 }) },
        { what: "5 in 60 ms, counted exactly", limit: exactRate(5, 60) },
        { what: "3 in 25 ms, counted exactly", limit: exactRate(3, 25) },
      ];
      const own = limits.map(({ what, limit }) => ({ what, limit: { ...limit, key: what } }));
      await clock.runAll(own, (named, i) => {
        return askWithRoom(clock, i % 2 === 0 ? one : two, named, 1000);
      });
    },
  }),

  defineStoreTest({
    name: "whoever waits exactly as long as told gets in, 40 times in a row",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(everyCountOverTime(1, 15), async ({ what, limit }) => {
        let last: Span | undefined;
        for (let round = 1; round <= 40; round++) {
          const first = await one.take(limit);
          if (first.admitted) last = first.counted;
          const refused = await two.check(limit);
          if (refused.admitted && (last === undefined || !answeredWithin(15, last, refused))) {
            last = limit.kind === LimitKind.FAILURES ? await two.finish(refused, 1) : refused;
            continue;
          }
          const which = `${what}, 1 in 15 ms, round ${round}`;
          expectSame(refused.admitted, false, `${which}, right after another: \`admitted\``);
          if (last !== undefined) {
            const [, most] = timeLeft(15 + limit.groupMs, last, refused);
            expectBetween(refused.first.waitMs, 0, most, `${which}: \`waitMs\``);
          }
          // A look tells it as well as a check.
          const { waitMs } = round % 2 === 0 ? await two.inspect(limit) : refused.first;
          await clock.waitAsTold(waitMs);
          const again = await two.take(limit);
          expectTrue(again.admitted, `${which}: told to wait ${waitMs} ms, did, and was refused`);
          last = again.counted;
        }
      });
    },
  }),

  defineStoreTest({
    name: "a request for several units is told when that many are free",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(everyCountOverTime(10, 300), async ({ what, limit }) => {
        const charges = [];
        for (let i = 0; i < 5; i++) {
          charges.push((await one.take({ ...limit, units: 2 })).counted);
          await clock.waitFor(15);
        }
        for (const [units, index] of [
          [1, 0],
          [4, 1],
          [10, 4],
        ] as const) {
          const look = await two.inspect({ ...limit, units });
          // Counted exactly, a unit is free when its request is a period old. At a pace, one after the other.
          const [least, most] =
            limit.countsForMs > 0
              ? timeLeft(limit.countsForMs, charges[index] as Span, look)
              : timeAtPace({ ...limit, units }, charges, look);
          const told = look.room ? 0 : look.waitMs;
          expectBetween(told, least, most + limit.groupMs, `${what}, ${units} of 10: \`waitMs\``);
        }
        const refused = await two.check({ ...limit, units: 10 });
        if (refused.admitted) return;
        await clock.waitAsTold(refused.first.waitMs);
        const again = await one.check({ ...limit, units: 10 });
        expectTrue(
          again.admitted,
          `${what}, 10 of 10: waited ${refused.first.waitMs} ms as told, and was refused`,
        );
      });
    },
  }),

  defineStoreTest({
    name: "trying again all the time makes nobody wait longer",
    test: async ({ processes: [one, two, three], clock }) => {
      await clock.runAll(everyCountOverTime(3, 6000), async ({ what, limit }) => {
        const { counted } = await one.take({ ...limit, units: 3 });
        const until = clock.now() + 150;
        for (let tries = 1; clock.now() < until; tries++) {
          const refused = await (tries % 2 === 0 ? two : three).check(limit);
          const [least, most] = timeLeft(limit.countsForMs > 0 ? 6000 : 2000, counted, refused);
          const which = `${what}, 3 of 3 used, try ${tries}`;
          expectBetween(refused.first.waitMs, least, most, `${which}: \`waitMs\``);
          if (tries % 5 === 0) await clock.waitFor(1);
        }
      });
    },
  }),

  defineStoreTest({
    name: "periods from 10 milliseconds to 366 days are counted",
    test: async ({ processes: [one, two], clock }) => {
      for (const periodMs of [10, 1000, 25 * DAY_MS, 366 * DAY_MS]) {
        for (const { what, limit } of everyCountOverTime(3, periodMs)) {
          const own = { ...limit, key: `${limit.key}-${periodMs}` };
          const { counted } = await one.take({ ...own, units: 3 });
          const refused = await two.check(own);
          const which = `${what}, 3 in ${periodMs} ms, all used`;
          const [least, most] = timeLeft(limit.countsForMs || periodMs / 3, counted, refused);
          const told = refused.admitted ? 0 : refused.first.waitMs;
          expectBetween(told, least, most + limit.groupMs, `${which}: \`waitMs\``);
          if (periodMs > 10 || refused.admitted) continue;
          await clock.waitAsTold(told);
          expectTrue(
            (await two.check(own)).admitted,
            `${which}: waited ${told} ms as told, and was refused`,
          );
        }
      }
    },
  }),

  defineStoreTest({
    name: "what is used is remembered until its time is over, also when nobody asks for a while",
    test: async ({ processes: [one, two] }) => {
      const counts = everyCountOverTime(5, 400).map(async ({ what, limit }) => {
        const { counted } = await one.take({ ...limit, units: 5 });
        await waitInRealTime(300);
        const look = await two.inspect({ ...limit, units: 0 });
        const { least } = countUse(limit, [charge(5, counted)], look);
        expectBetween(look.left, 0, Math.floor(5 - least), `${what}, 5 of 5 used: \`left\``);
      });
      const costs = bothRates(5, 400).map(async ({ what, limit }) => {
        const own = { ...limit, key: `${limit.key}-raised` };
        const work = await one.check(own);
        await one.finish(work, 15);
        await waitInRealTime(600);
        const look = await two.inspect({ ...own, units: 0 });
        const { least } = countAtPace(own, [charge(15, work)], look);
        const most = Math.max(0, Math.floor(5 - least));
        expectBetween(look.left, 0, most, `${what}, 15 of 5 used, after 600 ms: \`left\``);
      });
      await Promise.all([...counts, ...costs]);
    },
  }),

  defineStoreTest({
    name: "when nothing is used any more, all of it is there again",
    test: async ({ processes: [one, two], clock }) => {
      const counts = everyCountOverTime(5, 200);
      const byCheck = everyCountOverTime(5, 200, { name: "asked by a check" });
      await clock.runAll([...counts, ...byCheck], async ({ what, limit }, i) => {
        const own = { ...limit, key: `${limit.key}-${i}` };
        const { counted } = await one.take({ ...own, units: 2 });
        await clock.waitFor(20);
        await one.take({ ...own, units: 3 });
        let { fullAgainMs } = await two.inspect(own);
        if (i >= counts.length) {
          const refused = await two.check({ ...own, units: 5 });
          expectInTime(200, counted, refused);
          expectSame(refused.admitted, false, `${what}, 5 more when 5 of 5 are used: \`admitted\``);
          fullAgainMs = refused.first.fullAgainMs;
        }
        await clock.waitAsTold(fullAgainMs);
        const look = await two.inspect({ ...own, units: 0 });
        const said = `${what}: \`left\` and \`fullAgainMs\` after the ${fullAgainMs} ms of \`fullAgainMs\``;
        expectSame([look.left, look.fullAgainMs], [5, 0], said);
        expectTrue(
          (await two.check({ ...own, units: 5 })).admitted,
          `${what}: 5 of 5 were refused then`,
        );
      });
    },
  }),

  defineStoreTest({
    name: "charges that end together are kept as one, and none of them counts too short",
    test: async ({ processes: [one, two], clock }) => {
      const limit = exactRate(200, 2000, { groupMs: 20, tellFrees: true });
      const charges: Checked[] = [];
      for (let i = 0; i < 100; i++) {
        charges.push(await one.check(limit));
        if (i % 2 === 0) await clock.waitFor(1);
      }
      const refused = await two.check({ ...limit, units: 101 });
      expectInTime(limit.countsForMs, charges[0] as Checked, refused);
      expectSame(refused.admitted, false, "101 more when 100 of 200 are used: `admitted`");
      const entries = refused.first.frees ?? [];
      const lasted = refused.answeredAt - (charges[0] as Checked).sentAt;
      expectBetween(entries.length, 1, lasted / limit.groupMs + 2, "how many entries `frees` has");
      let counted = 0;
      for (const [i, [ms, units]] of entries.entries()) {
        const [least] = timeLeft(
          limit.countsForMs,
          charges[counted + units - 1] as Checked,
          refused,
        );
        const [, most] = timeLeft(
          limit.countsForMs + limit.groupMs,
          charges[counted] as Checked,
          refused,
        );
        expectBetween(
          ms,
          least,
          most,
          `entry ${i + 1} of \`frees\`, with ${units} units: its time`,
        );
        counted += units;
      }
      expectSame(counted, 100, "the units of all entries in `frees`");
    },
  }),
];

/** The shortest and the longest time until there is room at a pace, after requests for 2 units each. */
function timeAtPace(
  asked: StoreLimit,
  requests: readonly Span[],
  seen: Span,
): readonly [least: number, most: number] {
  const used = countAtPace(
    asked,
    requests.map((request) => charge(2, request)),
    seen,
  );
  const wait = (units: number) =>
    Math.max(0, units + asked.units - asked.size) * millisecondsPerUnit(asked);
  return [wait(used.least), wait(used.most) + ROUNDED_UP_MS];
}

/**
 * Six ask at the same moment, and again until one of them is refused. A millisecond later they begin anew.
 * Afterwards each answer is compared with what had passed at that moment.
 */
async function askWithoutPause(
  clock: TestClock,
  processes: readonly StoreProcess[],
  { what, limit }: NamedLimit,
  lastsMs: number,
): Promise<void> {
  const charges: Charge[] = [];
  const refusals: Checked[] = [];
  const until = clock.now() + lastsMs;
  while (clock.now() < until) {
    const all = await atOnce(6, processes, (process) => process.check(limit));
    const refused = all.filter(({ admitted }) => !admitted);
    for (const checked of all) if (checked.admitted) charges.push(charge(1, checked));
    refusals.push(...refused);
    if (refused.length > 0) await clock.waitFor(1);
  }
  expectNoPeriodOver(limit, charges, what);
  for (const refused of refusals) {
    const { most } = countUse(limit, charges, refused);
    const message = `${what}: refused after ${charges.length} had passed in all, when at most ${most.toFixed(2)} were used`;
    expectTrue(most + 1 > limit.size, message);
  }
}

/**
 * Six ask at the same moment, and again when the store has told, until so many have passed. A second late, since a charge
 * that is made right when others end can count hardly longer than the period, and nobody is that fast each time.
 */
async function neverStopAsking(
  clock: TestClock,
  processes: readonly StoreProcess[],
  limit: StoreLimit,
  many: number,
): Promise<readonly Charge[]> {
  const charges: Charge[] = [];
  // A right store needs fewer rounds, and a wrong one doesn't keep the test for ever.
  for (let round = 0; charges.length < many && round < many; round++) {
    const all = await atOnce(6, processes, (process) => process.check(limit));
    for (const checked of all) if (checked.admitted) charges.push(charge(1, checked));
    const refused = all.find(({ admitted }) => !admitted);
    if (refused !== undefined) {
      await clock.waitAsTold(refused.first.waitMs);
      await clock.waitFor(1000);
    } else if (charges.length < limit.size) await clock.waitFor(limit.countsForMs / 50);
  }
  return charges;
}

/** Asks as soon as there is room for certain, or a little later. */
async function askWithRoom(
  clock: TestClock,
  process: StoreProcess,
  { what, limit }: NamedLimit,
  lastsMs: number,
): Promise<void> {
  const random = createRandom(1);
  const charges: Charge[] = [];
  const until = clock.now() + lastsMs;
  const pauseMs = limit.countsForMs > 0 ? limit.countsForMs / 2 : limit.microsecondsPerUnit / 1000;
  while (clock.now() < until) {
    const asked: StoreLimit = { ...limit, units: 1 + random(limit.size) };
    if (random(2) === 0) await clock.waitFor((pauseMs * random(100)) / 100);
    while (!hasRoom(asked, charges, clock.now())) await clock.waitFor(1);
    const checked = await process.check(asked);
    const message = `${what}: request ${charges.length + 1}, for ${asked.units}, was refused, and there was room`;
    expectTrue(checked.admitted, message);
    charges.push(charge(asked.units, checked));
  }
}

function hasRoom(asked: StoreLimit, charges: readonly Charge[], now: number): boolean {
  return (
    countUse(asked, charges, { sentAt: now, answeredAt: now }).most + asked.units <= asked.size
  );
}
