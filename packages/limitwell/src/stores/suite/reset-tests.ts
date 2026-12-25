import { expectSame } from "./expect.js";
import {
  bothFailures,
  bothRates,
  everyKindWithoutPlaces,
  exactFailures,
  failuresAtPace,
  type NamedLimit,
  openWork,
} from "./limits.js";
import { defineStoreTest, Need } from "./store-test.js";
import { CLOCK_MARGIN_MS, HOUR_MS } from "./time.js";

function everyCount(size: number): readonly NamedLimit[] {
  return [...everyKindWithoutPlaces(size, HOUR_MS), ...bothFailures(size, HOUR_MS)];
}

export const resetTests = [
  defineStoreTest({
    name: "a reset forgets one caller at one limit, in every process, and says whether there was anything",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyCount(5)) {
        const ada = { ...limit, key: `${limit.key}-ada` };
        const eve = { ...limit, key: `${limit.key}-eve` };
        expectSame(await two.reset(ada), false, `${what}: the answer when nothing is used`);
        await one.take({ ...ada, units: 5 });
        await one.take({ ...eve, units: 2 });
        expectSame(await two.reset(ada), true, `${what}: the answer when 5 of 5 are used`);
        expectSame(
          [await one.left(ada), await one.left(eve)],
          [5, 3],
          `${what}: left for both callers`,
        );
        expectSame(await one.reset(ada), false, `${what}: the answer right after a reset`);
        expectSame(
          (await one.check({ ...ada, units: 5 })).admitted,
          true,
          `${what}, 5 of 5 after a reset`,
        );
      }
    },
  }),

  defineStoreTest({
    name: "several limits can be forgotten in one call, also when only one of them was used",
    test: async ({ processes: [one, two] }) => {
      const limits = everyCount(5).map(({ limit }) => limit);
      for (const used of limits) {
        await one.take(used);
        expectSame(await two.reset(...limits), true, `only ${used.name} used: the answer`);
        const left = await Promise.all(limits.map((limit) => one.left(limit)));
        expectSame(left, [5, 5, 5, 5, 5], `only ${used.name} used: what is left at each`);
      }
    },
  }),

  defineStoreTest({
    name: "a reset forgets a pause, also one that is over, whatever it asks for",
    test: async ({ processes: [one, two], clock }) => {
      for (const { what, limit } of bothRates(5, HOUR_MS)) {
        for (const [when, lastsMs, afterMs] of [
          ["in it", HOUR_MS, 0],
          ["after it", 20, 20 + CLOCK_MARGIN_MS],
        ] as const) {
          const own = { ...limit, key: `${limit.key}-${lastsMs}` };
          const pause = await one.pause(own, lastsMs);
          await clock.waitSince(pause, afterMs);
          await two.reset({ ...own, units: 5 });
          expectSame(await one.left(own), 5, `${what}, a pause and a reset ${when}: what is left`);
        }
      }
    },
  }),

  defineStoreTest({
    name: "a reset leaves work alone that still runs",
    test: async ({ processes: [one, two] }) => {
      const open = openWork(5);
      const running = await one.check(open);
      expectSame(await two.reset(open), false, "open work: the answer");
      expectSame(await two.left(open), 4, "open work: what is left beside one that runs");
      await one.finish(running);
      expectSame(await two.left(open), 5, "open work: what is left when it has ended");
      for (const limit of [exactFailures(5, HOUR_MS), failuresAtPace(5, HOUR_MS)]) {
        const attempt = await one.check(limit);
        await one.take({ ...limit, units: 3 });
        expectSame(
          await two.reset(limit),
          true,
          `${limit.name}, three failed and one runs: the answer`,
        );
        expectSame(
          await two.left(limit),
          4,
          `${limit.name}: what is left beside the attempt that runs`,
        );
        expectSame(await two.reset(limit), false, `${limit.name}, only one that runs: the answer`);
        await one.finish(attempt, 1);
        expectSame(
          await two.left(limit),
          4,
          `${limit.name}: what is left when that one has failed`,
        );
      }
    },
  }),

  defineStoreTest({
    name: "a reset also forgets attempts whose end nobody told, before any check has counted them",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [died, other], clock }) => {
      for (const limit of [exactFailures(5, HOUR_MS), failuresAtPace(5, HOUR_MS)]) {
        let last = await died.check(limit, 40);
        for (let i = 0; i < 3; i++) last = await died.check(limit, 40);
        const running = await other.check(limit);
        await clock.waitSince(last, 50);
        expectSame(await other.reset(limit), true, `${limit.name}: the answer`);
        expectSame(
          await other.left(limit),
          4,
          `${limit.name}: what is left beside the one that runs`,
        );
        expectSame(await other.reset(limit), false, `${limit.name}: the answer to a second reset`);
        await other.finish(running, 0);
        expectSame(await other.left(limit), 5, `${limit.name}: what is left when nothing runs`);
      }
    },
  }),
];
