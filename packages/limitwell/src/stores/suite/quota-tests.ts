import type { StoreLimit } from "../store.js";
import { expectBetween, expectSame, expectTrue, KNOW_CALLS_AGAIN } from "./expect.js";
import { exactRate, longQuota, quotaUntil } from "./limits.js";
import type { StoreProcess } from "./store-process.js";
import { defineStoreTest, Need } from "./store-test.js";
import { DAY_MS, expectInTime, HOUR_MS, timeLeft } from "./time.js";

const MINUTE_MS = 60_000;

/** The same quota as a process sees it whose periods begin and end so much later. */
function shiftPeriods(limit: StoreLimit, ms: number): StoreLimit {
  const [before = 0, now = 0, next = 0, end = 0] = limit.periods ?? [];
  return { ...limit, periods: [before + ms, now + ms, next + ms, end + ms] };
}

/** How many of so many requests pass, one after the other. */
async function countPassed(process: StoreProcess, limit: StoreLimit, tries: number) {
  let passed = 0;
  for (let i = 0; i < tries; i++) if ((await process.check(limit)).admitted) passed++;
  return passed;
}

export const quotaTests = [
  defineStoreTest({
    name: "a quota counts until its period ends, and whoever waits as told gets in right then",
    test: async ({ processes: [one, two], clock }) => {
      for (const round of [1, 2, 3]) {
        const read = await one.readClock();
        const limit = quotaUntil(read.time + 500, 2, { key: `round-${round}` });
        expectSame((await two.inspect(limit)).fullAgainMs, 0, "nothing used: `fullAgainMs`");
        await one.check({ ...limit, units: 2 });
        for (const afterMs of [0, 250, 400]) {
          await clock.waitSince(read, afterMs);
          const refused = await two.check(limit);
          expectInTime(500, read, refused);
          const which = `2 of 2 used, ${500 - afterMs} ms before the end of the period`;
          expectSame([refused.admitted, refused.first.left], [false, 0], which);
          const [least, most] = timeLeft(500, read, refused);
          expectBetween(refused.first.waitMs, least, most, `${which}: \`waitMs\``);
          expectBetween(refused.first.fullAgainMs, least, most, `${which}: \`fullAgainMs\``);
        }
        // A look tells it as well as a check.
        const told = round === 2 ? await one.inspect(limit) : await one.check(limit);
        expectInTime(500, read, told);
        const { waitMs } = "first" in told ? told.first : told;
        await clock.waitAsTold(waitMs);
        const next = await two.check(limit);
        expectSame(
          [next.admitted, next.first.left],
          [true, 1],
          `2 of 2 used: waited ${waitMs} ms as told, and asked again`,
        );
        const [least, most] = timeLeft(500 + DAY_MS, read, next);
        expectBetween(next.first.fullAgainMs, least, most, "the next period: `fullAgainMs`");
      }
    },
  }),

  defineStoreTest({
    name: "a quota goes on with the same count when its size changes, however much",
    test: async ({ processes: [one, two] }) => {
      const limit = longQuota(10);
      await one.check({ ...limit, units: 8 });
      const small = await two.check({ ...limit, size: 5 });
      expectSame([small.admitted, small.first.left], [false, 0], "8 used, and now of 5");
      expectSame(await two.left({ ...limit, size: 1000 }), 992, "8 used, and now of 1,000: left");
      expectSame(await two.left(limit), 2, "8 used, and of 10 again: left");
    },
  }),

  defineStoreTest({
    name: "processes with different tables of time zones share the count of a quota",
    test: async ({ processes: [one, two] }) => {
      const { time } = await one.readClock();
      const limit = quotaUntil(time + 2 * HOUR_MS, 10);
      const other = shiftPeriods(limit, HOUR_MS);
      let passed = 0;
      for (let i = 0; i < 15; i++)
        passed += (await countPassed(one, limit, 1)) + (await countPassed(two, other, 1));
      expectSame(passed, 10, "10 asked for in turns, with ends an hour apart: how many passed");
    },
  }),

  defineStoreTest({
    name: "a call about a quota fails when the clock of the store is in none of its periods, and charges nothing",
    test: async ({ processes: [one] }) => {
      const { time } = await one.readClock();
      const rate = exactRate(5, HOUR_MS);
      for (const [when, endsAt] of [
        ["long ago", time - 9 * DAY_MS],
        ["to come", time + 9 * DAY_MS],
      ] as const) {
        const limit = quotaUntil(endsAt, 5, { key: when });
        for (const [call, ask] of [
          ["check", () => one.check([rate, limit])],
          ["inspect", () => one.inspect(limit)],
          ["reset", () => one.reset(limit)],
        ] as const) {
          const failed = await ask().then(
            () => false,
            () => true,
          );
          expectTrue(failed, `All periods of a quota are ${when}, and ${call} was answered`);
        }
      }
      expectSame(await one.left(rate), 5, "what is left at a rate that was asked with it");
    },
  }),

  defineStoreTest({
    name: "a correction holds for the period of its charge, and changes nothing in the next one",
    test: async ({ processes: [one, two], clock }) => {
      const read = await one.readClock();
      const limit = quotaUntil(read.time + 200, 10, { units: 5 });
      const lower = await one.check(limit);
      const higher = await one.check(limit);
      expectInTime(200, read, higher);
      await clock.waitSince(read, 206);
      await two.check(limit);
      for (const [work, cost] of [
        [lower, 0],
        [higher, 9],
        [higher, 1],
      ] as const) {
        await one.finish(work, cost);
        const which = `5 of 10 used in the next period, and 5 of before turned out as ${cost}`;
        expectSame(await two.left(limit), 5, `${which}: what is left`);
      }
    },
  }),

  defineStoreTest({
    name: "a correction that comes when all periods of its quota are long over changes nothing, and doesn't fail",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const { time } = await one.readClock();
      const limit = quotaUntil(time + HOUR_MS, 3);
      const work = await one.check(limit);
      await clock.jump(60 * DAY_MS);
      await one.finish(work, 3);
      const later = shiftPeriods(limit, 60 * DAY_MS);
      await two.check(later);
      await one.finish(work, 0);
      expectSame(await two.left(later), 2, "1 used of 3, two months later: what is left");
    },
  }),

  defineStoreTest({
    name: "after a reset, what a quota had counted before isn't given back, and what is added counts",
    test: async ({ processes: [one, two], clock }) => {
      const limit = longQuota(20, { units: 6 });
      const lower = await one.check(limit);
      const higher = await one.check(limit);
      await clock.waitFor(5); // a store may tell the charges before and after by their time
      await two.reset(limit);
      await two.check(limit);
      await one.finish(lower, 0);
      expectSame(
        await two.left(limit),
        14,
        "6 used of 20 after a reset, and 6 of before given back",
      );
      await one.finish(higher, 9);
      expectSame(await two.left(limit), 11, "6 used, and 6 of before turned out as 9: left");
      for (const [cost, left] of [
        [7, 13],
        [0, 14],
      ] as const) {
        await one.finish(higher, cost);
        expectSame(await two.left(limit), left, `6 used, and those 9 turned out as ${cost}: left`);
      }
      await one.finish(lower, 2);
      expectSame(await two.left(limit), 12, "6 used, and 0 of before turned out as 2: left");
    },
  }),

  defineStoreTest({
    name: "a check that arrives again after the period of its quota isn't charged to the next one",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two], clock }) => {
      const read = await one.readClock();
      const limit = quotaUntil(read.time + 200, 10, { units: 4 });
      const first = await one.check(limit);
      expectInTime(200, read, first);
      await clock.waitSince(read, 206);
      const again = await one.repeatCheck(first);
      expectSame(again.admitted, true, "the check that arrived again: `admitted`");
      const left = await two.left(limit);
      expectSame(left, 10, "what is left in the next period", KNOW_CALLS_AGAIN);
      await two.check(limit);
      await one.finish(again, 0);
      expectSame(await two.left(limit), 6, "4 used, and the 4 of before given back: what is left");
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back over the end of a period, nobody gets the one before once more",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const { time } = await one.readClock();
      const limit = quotaUntil(time - MINUTE_MS + DAY_MS, 3);
      await one.check({ ...limit, units: 3 });
      await clock.jump(-HOUR_MS / 2);
      const before = shiftPeriods(limit, -DAY_MS);
      const refused = await two.check(before);
      expectSame(refused.admitted, false, "3 of 3 used, and the clock back by 30 minutes");
      await clock.jump(Number(refused.first.waitMs));
      expectSame(await countPassed(two, limit, 5), 3, "after the time told: how many of 5 passed");
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back within a period, nobody gets it once more, and a cost is still corrected",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const { time } = await one.readClock();
      const limit = quotaUntil(time + HOUR_MS, 10);
      await one.check({ ...limit, units: 2 });
      await clock.jump(-3 * HOUR_MS);
      const work = await two.check({ ...limit, units: 7 });
      expectSame(work.first.left, 1, "2 used of 10, the clock back by 3 hours, and 7 more: left");
      await two.finish(work, 1);
      expectSame(await one.left(limit), 7, "2 used of 10, and those 7 turned out as 1: left");
    },
  }),

  defineStoreTest({
    name: "after the clock of the store went back and a reset, what a quota had counted before isn't given back",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const { time } = await one.readClock();
      const limit = quotaUntil(time + HOUR_MS, 10);
      await one.check(limit);
      await clock.jump(-HOUR_MS / 2);
      const work = await one.check({ ...limit, units: 6 });
      await clock.waitFor(5); // a store may tell the charges before and after by their time
      await two.reset(limit);
      await two.check(limit);
      await one.finish(work, 0);
      expectSame(
        await two.left(limit),
        9,
        "1 used of 10 after a reset, and 6 of before given back",
      );
      await one.finish(work, 3);
      await one.finish(work, 0);
      expectSame(await two.left(limit), 9, "3 added for those 6, and given back again: left");
    },
  }),

  defineStoreTest({
    name: "a look while the clock of the store is a day behind gives nothing of a quota back",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const read = await one.readClock();
      const limit = quotaUntil(read.time + 3 * HOUR_MS, 3);
      await one.check({ ...limit, units: 3 });
      await clock.jump(-DAY_MS);
      await two.inspect(limit);
      await clock.jump(DAY_MS);
      expectSame(await two.left(limit), 0, "3 of 3 used, and the clock is right again: left");
    },
  }),

  defineStoreTest({
    name: "a period that the clock of the store was in for a moment isn't used up by that",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const { time } = await one.readClock();
      const limit = quotaUntil(time + HOUR_MS, 3);
      const next = shiftPeriods(limit, DAY_MS);
      await one.check(limit);
      await clock.jump(DAY_MS);
      await one.check({ ...next, units: 3 });
      await clock.jump(-DAY_MS);
      const passed = await countPassed(two, limit, 5);
      expectBetween(passed, 2, 3, "the clock is right again: how many of 5 passed in this period");
      await clock.jump(DAY_MS);
      expectSame(await countPassed(two, next, 5), 3, "how many of 5 passed in the next period");
    },
  }),
];
