import { expectBetween, expectSame, expectTrue } from "./expect.js";
import {
  bothFailures,
  bothRates,
  everyKindWithoutPlaces,
  exactRate,
  millisecondsPerUnit,
  rateAtPace,
} from "./limits.js";
import type { Checked } from "./store-process.js";
import { defineStoreTest } from "./store-test.js";
import { expectInTime, HOUR_MS, timeLeft } from "./time.js";

export const costTests = [
  defineStoreTest({
    name: "a lower cost gives the rest back, and a higher one counts in full, also beyond the limit",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithoutPlaces(1000, HOUR_MS)) {
        const lower = await one.check({ ...limit, units: 10 });
        await one.finish(lower, 3);
        expectSame(await two.left(limit), 997, `${what}: what is left when 10 turned out as 3`);
        const higher = await one.check({ ...limit, units: 10 });
        await one.finish(higher, 500);
        expectSame(
          await two.left(limit),
          497,
          `${what}: what is left when 10 more turned out as 500`,
        );
        const same = await one.check({ ...limit, units: 7 });
        await one.finish(same, 7);
        expectSame(await two.left(limit), 490, `${what}: what is left when 7 more turned out as 7`);
        await one.finish(await one.check({ ...limit, units: 10 }), 5000);
        const refused = await two.check(limit);
        expectSame(
          [refused.admitted, refused.first.left],
          [false, 0],
          `${what}: far over the limit`,
        );
      }
    },
  }),

  defineStoreTest({
    name: "what goes far beyond a limit is remembered in full, also when its pace is no whole number",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of bothRates(70_000, 60_000)) {
        const asked = { ...limit, units: 1000 };
        const work = await one.check(asked);
        await one.finish(work, 350_000);
        for (const which of ["first", "second"]) {
          const refused = await two.check(asked);
          const [least, most] = timeLeft(281_000 * millisecondsPerUnit(limit), work, refused);
          expectBetween(
            refused.first.waitMs,
            least,
            most,
            `${what}, the ${which} refusal: \`waitMs\``,
          );
        }
      }
    },
  }),

  defineStoreTest({
    name: "failures far beyond a limit are remembered in full",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of bothFailures(200, HOUR_MS)) {
        await one.finish(await one.check(limit), 600);
        expectSame(await two.left(limit), 0, `${what}: what is left of 200 after 600`);
        expectSame((await two.check(limit)).admitted, false, `${what}: \`admitted\` after 600`);
      }
    },
  }),

  defineStoreTest({
    name: "a higher cost counts in full when nothing of its request counts any more",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(bothRates(100, 250), async ({ what, limit }) => {
        const work = await one.check(limit);
        await clock.waitSince(work, limit.countsForMs > 0 ? 260 : 10);
        const corrected = await one.finish(work, 61);
        const look = await two.inspect({ ...limit, units: 41 });
        const which = `${what}, 1 turned out as 61 after its time`;
        if (limit.countsForMs === 0) {
          const drained = (look.answeredAt - corrected.sentAt) / millisecondsPerUnit(limit);
          expectBetween(look.left, 40, 41 + drained, `${which}: \`left\``);
          return;
        }
        expectInTime(250, corrected, look);
        expectSame(look.left, 40, `${which}: \`left\``);
        const [least, most] = timeLeft(250, corrected, look);
        expectBetween(look.room ? 0 : look.waitMs, least, most, `${which}: \`waitMs\` for 41`);
      });
    },
  }),

  defineStoreTest({
    name: "a cost that is given back late lets nothing extra through",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(bothRates(5, 250), async ({ what, limit }) => {
        const slow: Checked[] = [];
        for (let i = 0; i < 5; i++) slow.push(await one.check(limit));
        await clock.waitSince(slow[4] as Checked, 256);
        const all = await two.check({ ...limit, units: 5 });
        expectTrue(all.admitted, `${what}: 5 of 5 were refused after a whole period`);
        for (const work of slow) await one.finish(work, 0);
        const look = await two.inspect({ ...limit, units: 0 });
        const drained = (look.answeredAt - all.sentAt) / millisecondsPerUnit(limit);
        const which = `${what}: what is left after 5 old ones were given back`;
        if (limit.countsForMs === 0) return expectBetween(look.left, 0, drained, which);
        expectInTime(250, all, look);
        expectSame(look.left, 0, which);
      });
    },
  }),

  defineStoreTest({
    name: "the last cost is the one that counts, however often it is corrected",
    test: async ({ processes: [one, two] }) => {
      const rows = [
        [0, 80],
        [50, 900, 20],
        [5000, 50],
        [100, 5000, 80],
        [900, 20, 500, 60],
        [3000, 2000, 1000, 0],
      ];
      // With 200, a store may have a single byte for the units, and most of these costs don't fit into one.
      for (const size of [200, 1000]) {
        for (const { what, limit } of everyKindWithoutPlaces(size, HOUR_MS)) {
          for (const costs of rows) {
            const key = `${limit.key}-${size}-${costs.join("-")}`;
            const own = { ...limit, key, units: 50 };
            const work = await one.check(own);
            for (const cost of costs) await one.finish(work, cost);
            const which = `${what}, ${size}, 50 corrected to ${costs.join(", ")}`;
            expectSame(await two.left(own), size - (costs.at(-1) ?? 0), `${which}: \`left\``);
          }
        }
      }
    },
  }),

  defineStoreTest({
    name: "a charge that was corrected to nothing keeps its time for the next correction",
    test: async ({ processes: [one, two], clock }) => {
      const limit = exactRate(10, HOUR_MS, { units: 4 });
      const work = await one.check(limit);
      await clock.waitFor(60);
      await one.finish(work, 0);
      expectSame(await two.left(limit), 10, "4 of 10 corrected to nothing: what is left");
      await one.finish(work, 6);
      const look = await two.inspect(limit);
      const [least, most] = timeLeft(HOUR_MS, work, look);
      const what = "4 of 10 corrected to nothing and then to 6";
      expectSame(look.left, 4, `${what}: what is left`);
      expectBetween(look.fullAgainMs, least, most + limit.groupMs, `${what}: \`fullAgainMs\``);
    },
  }),

  defineStoreTest({
    name: "several corrections downwards give back no more than was charged, and nothing of others",
    test: async ({ processes: [one, two], clock }) => {
      const atPace = async () => {
        // About half of the 60 has drained when it is given back, in four steps, beside 40 of somebody else.
        const limit = rateAtPace(100, 600);
        const work = await one.check({ ...limit, units: 60 });
        await clock.waitSince(work, 180);
        const other = await two.check({ ...limit, units: 40 });
        for (const cost of [45, 30, 15, 0]) await one.finish(work, cost);
        const look = await two.inspect({ ...limit, units: 0 });
        const ofOther = 40 - (look.answeredAt - other.sentAt) / 6 - 0.5;
        expectBetween(
          look.left,
          60,
          100 - ofOther,
          "a rate at a pace: what is left beside 40 of others",
        );
      };
      const exactly = async () => {
        // The 15 that came on top after its time stand beside 40 of somebody else that end at the same moment.
        const limit = exactRate(128, 400, { groupMs: 100 });
        const work = await one.check({ ...limit, units: 25 });
        await clock.waitSince(work, 506);
        const first = await one.finish(work, 27);
        await one.finish(work, 40);
        await two.check({ ...limit, units: 40 });
        for (const cost of [13, 8, 0]) await one.finish(work, cost);
        const look = await two.inspect({ ...limit, units: 0 });
        expectInTime(400, first, look);
        expectSame(look.left, 88, "a rate that counts exactly: what is left beside 40 of others");
      };
      const raisedAtPace = async () => {
        // The 10 have drained when 5 more are counted, and only those 5 can be given back, not 50 of somebody else.
        const limit = rateAtPace(100, 1000);
        const work = await one.check({ ...limit, key: "raised", units: 10 });
        await clock.waitSince(work, 105);
        const other = await two.check({ ...limit, key: "raised", units: 50 });
        for (const cost of [15, 12, 0]) await one.finish(work, cost);
        const look = await two.inspect({ ...limit, key: "raised", units: 0 });
        const ofOther = 50 - (look.answeredAt - other.sentAt) / 10 - 0.5;
        expectBetween(
          look.left,
          50,
          100 - ofOther,
          "a rate at a pace: what is left beside 50 of others",
        );
      };
      await clock.runAll([atPace, exactly, raisedAtPace], (work) => work());
    },
  }),

  defineStoreTest({
    name: "what goes beyond a limit that counts exactly is paid back at the pace, and then it is over",
    test: async ({ processes: [one, two], clock }) => {
      const limit = exactRate(10, 150);
      const work = await one.check(limit);
      await clock.waitFor(60);
      const corrected = await one.finish(work, 25);
      expectInTime(150, work, corrected);
      // They drain from the request on. 25 and 1 more leave 10 when 16 have drained, at 15 ms each.
      const refused = await two.check(limit);
      const [least, most] = timeLeft(16 * 15, work, refused);
      const { waitMs } = refused.first;
      expectBetween(waitMs, least, most, "25 used of 10: `waitMs`");
      await clock.waitAsTold(waitMs);
      const next = await two.check(limit);
      expectTrue(next.admitted, `25 used of 10: waited ${waitMs} ms as told, and was refused`);
      const after = await one.check({ ...limit, units: 2 });
      const [soonest, latest] = timeLeft(18 * 15, work, after);
      const told = after.admitted ? 0 : after.first.waitMs;
      expectBetween(
        told,
        soonest,
        latest,
        "paying back, 2 more after the next has passed: `waitMs`",
      );
      await clock.waitSince(after, 200);
      const last = await two.check({ ...limit, units: 10 });
      expectTrue(last.admitted, "10 of 10 were refused after everything was paid back");
      const full = await one.check(limit);
      expectInTime(150, last, full);
      const [first, end] = timeLeft(150, last, full);
      expectBetween(
        full.first.waitMs,
        first,
        end + 1,
        "10 used of 10, nothing to pay back: `waitMs`",
      );
    },
  }),
];
