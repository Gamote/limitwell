import { expectBetween, expectSame, expectTrue } from "./expect.js";
import {
  everyCountOverTime,
  everyKind,
  everyKindWithPlaces,
  exactRate,
  failuresAtPace,
  type NamedLimit,
} from "./limits.js";
import type { Checked } from "./store-process.js";
import { defineStoreTest } from "./store-test.js";
import { DAY_MS, expectInTime, HOUR_MS, timeLeft } from "./time.js";

export const changedLimitTests = [
  defineStoreTest({
    name: "a raised limit gives room at once",
    test: async ({ processes: [one, two] }) => {
      // Of the largest limit, too, a slow store has answered before one unit has drained.
      const periodMs = 10 * DAY_MS;
      // A store can keep numbers in as few bytes as a limit of this size needs, and a larger one can need more.
      for (const [size, raisedTo] of [
        [10, 18],
        [100, 190],
        [200, 300],
        [50_000, 70_000],
      ] as const) {
        for (const [i, { what: kind }] of everyKind(size, periodMs).entries()) {
          const what = `${kind}, raised from ${size} to ${raisedTo}`;
          const own = { key: `${size}-${i}` };
          const { limit } = everyKind(size, periodMs, own)[i] as NamedLimit;
          const { limit: larger } = everyKind(raisedTo, periodMs, own)[i] as NamedLimit;
          await one.take({ ...limit, units: size });
          expectSame((await one.check(limit)).admitted, false, `${what}, 1 too many: \`admitted\``);
          expectSame(await two.left(larger), raisedTo - size, `${what}: what is left`);
          const more = await two.check({ ...larger, units: raisedTo - size });
          expectSame([more.admitted, more.first.left], [true, 0], `${what}: as many more`);
        }
      }
    },
  }),

  defineStoreTest({
    name: "a lowered limit waits until enough has gone, and tells that time right each time",
    test: async ({ processes: [one, two], clock }) => {
      const lowered = everyCountOverTime(10, 300);
      await clock.runAll(everyCountOverTime(20, 300), async ({ what, limit }, i) => {
        const smaller = lowered[i]?.limit ?? limit;
        const { counted } = await one.take({ ...limit, units: 20 });
        // At a pace, 11 of them have to drain, still at the pace they were counted with.
        const goneAfter = limit.countsForMs > 0 ? 300 + limit.groupMs : 11 * 15;
        for (let tries = 1; tries <= 3; tries++) {
          const refused = await two.check(smaller);
          expectInTime(goneAfter, counted, refused);
          const [least, most] = timeLeft(goneAfter, counted, refused);
          const told = refused.admitted ? 0 : refused.first.waitMs;
          expectBetween(
            told,
            least - limit.groupMs,
            most,
            `${what}, 20 used, now of 10, try ${tries}: \`waitMs\``,
          );
        }
        const refused = await two.check(smaller);
        expectInTime(goneAfter, counted, refused);
        await clock.waitAsTold(refused.first.waitMs);
        const message = `${what}, lowered from 20 to 10: waited ${refused.first.waitMs} ms as told, and was refused`;
        expectTrue((await two.check(smaller)).admitted, message);
      });
    },
  }),

  defineStoreTest({
    name: "a lowered limit waits for all that are too many now, each with a time of its own",
    test: async ({ processes: [one, two], clock }) => {
      const limits = [20, 200].map((size) => exactRate(size, 3000, { key: `${size}` }));
      await clock.runAll(limits, async (limit) => {
        const taken = [];
        for (let i = 0; i < 4; i++) {
          taken.push((await one.take({ ...limit, units: limit.size / 4 })).counted);
          await clock.waitFor(40);
        }
        // Half of them and one more have to go, so the third part has to.
        const smaller = { ...limit, size: limit.size / 2 };
        const refused = await two.check(smaller);
        const third = taken[2] as Checked;
        expectInTime(3000, taken[0] as Checked, refused);
        const [least, most] = timeLeft(3000, third, refused);
        const what = `${limit.size} used at four moments, now of ${smaller.size}: \`waitMs\``;
        expectBetween(refused.first.waitMs, least, most + limit.groupMs, what);
      });
    },
  }),

  defineStoreTest({
    name: "what is used drains at the new pace as soon as a request is charged with it",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyCountOverTime(10, 60_000).filter(
        ({ limit }) => limit.countsForMs === 0,
      )) {
        const first = await one.take({ ...limit, units: 4 });
        const faster = { ...limit, microsecondsPerUnit: limit.microsecondsPerUnit / 2 };
        const second = await two.take({ ...faster, units: 6 });
        const refused = await one.check(faster);
        // A part of a unit has drained between the two, at the old pace.
        const [least] = timeLeft(3000, first.counted, refused);
        const [, most] = timeLeft(3000, second.counted, refused);
        const which = `${what}, 6 s for a unit, then 3 s: \`waitMs\``;
        expectBetween(refused.first.waitMs, least, most, which);
      }
    },
  }),

  defineStoreTest({
    name: "a failure drains at the pace of its own limit, whatever was asked since its attempt began",
    test: async ({ processes: [one, two] }) => {
      const slow = failuresAtPace(10, 60_000);
      const fast = { ...slow, microsecondsPerUnit: slow.microsecondsPerUnit / 2 };
      const first = await one.take({ ...slow, units: 4 });
      const attempt = await one.check({ ...fast, units: 5 });
      const during = await two.inspect({ ...slow, units: 7 });
      const [soonest, latest] = timeLeft(6000, first.counted, during);
      const begun = "4 failures of 10 at 6 s for a unit, and an attempt at 3 s that runs";
      expectBetween(during.waitMs, soonest, latest, `${begun}: \`waitMs\` for 7`);
      const right = await two.check(slow);
      const failed = await one.finish(attempt, 5);
      await two.finish(right, 0);
      const refused = await two.check({ ...slow, units: 2 });
      // A part of a unit has drained between the two failures, at the old pace.
      const [least] = timeLeft(3000, first.counted, refused);
      const [, most] = timeLeft(3000, failed, refused);
      const which = "9 failures of 10, the last at 3 s for a unit and others asked at 6 s";
      expectBetween(refused.first.waitMs, least, most, `${which}: \`waitMs\` for 2`);
    },
  }),

  defineStoreTest({
    name: "open work goes on when its limit is lowered, and new work waits until there is room under the new number",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithPlaces(8, HOUR_MS)) {
        const lower = { ...limit, size: 5 };
        const works = [];
        for (let i = 0; i < 8; i++) works.push(await one.check(limit));
        expectSame(await two.left(lower), 0, `${what}, 8 open, now of 5: \`left\``);
        for (const [i, work] of works.slice(0, 4).entries()) {
          expectSame(
            (await two.check(lower)).admitted,
            false,
            `${what}, ${8 - i} open, now of 5: \`admitted\``,
          );
          await one.finish(work);
        }
        const next = await two.check(lower);
        expectSame([next.admitted, next.first.left], [true, 0], `${what}, 4 open, now of 5`);
      }
    },
  }),
];
