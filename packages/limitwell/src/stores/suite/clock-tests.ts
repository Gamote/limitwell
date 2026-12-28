import { LimitKind } from "../../limits/limit.js";
import { expectBetween, expectSame, expectTrue } from "./expect.js";
import {
  everyCountOverTime,
  everyKindWithPlaces,
  exactRate,
  millisecondsPerUnit,
  openWork,
  rateAtPace,
} from "./limits.js";
import { defineStoreTest, Need } from "./store-test.js";
import { CLOCK_MARGIN_MS, HOUR_MS, timeLeft, waitInRealTime } from "./time.js";

const MINUTE_MS = 60_000;

export const clockTests = [
  defineStoreTest({
    name: "when the clock of the store goes back, nobody gets in early and nobody is kept out for longer",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      for (const { what, limit } of everyCountOverTime(10, MINUTE_MS)) {
        const { counted } = await one.take({ ...limit, units: 10 });
        const partly = { ...limit, key: `${limit.key}-partly` };
        await one.take({ ...partly, units: 4 });
        await clock.jump(-HOUR_MS);
        const rest = await two.check({ ...partly, units: 6 });
        expectSame(
          [rest.admitted, rest.first.left],
          [true, 0],
          `${what}, 4 of 10 used, and the clock an hour back: 6 more`,
        );
        const refused = await two.check(limit);
        const which = `${what}, 10 of 10 used, and the clock an hour back`;
        expectSame(refused.admitted, false, `${which}: \`admitted\``);
        const [least, most] = timeLeft(limit.countsForMs || MINUTE_MS / 10, counted, refused);
        const { waitMs } = refused.first;
        expectBetween(
          waitMs,
          least,
          most + (refused.answeredAt - counted.sentAt),
          `${which}: \`waitMs\``,
        );
        await clock.jump(Number(waitMs) + 1);
        expectSame(
          (await two.check(limit)).admitted,
          true,
          `${which}, after the time told: \`admitted\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "what was over before the clock of the store went back counts for one more period at most",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      // Back to half a minute after the charge, and to long before it.
      for (const backMs of [1.5 * MINUTE_MS, HOUR_MS]) {
        for (const { what, limit } of everyCountOverTime(10, MINUTE_MS)) {
          const own = { ...limit, key: `${limit.key}-${backMs}` };
          await one.take({ ...own, units: 10 });
          await clock.jump(2 * MINUTE_MS);
          await clock.jump(-backMs);
          // A store may not have removed it yet, so both are right: that nothing is used, and that it counts again.
          const which = `${what}, 10 of 10 over, and the clock back by ${backMs / MINUTE_MS} minutes`;
          const look = await two.inspect(own);
          const longest = MINUTE_MS + limit.groupMs + CLOCK_MARGIN_MS;
          expectBetween(look.fullAgainMs, 0, longest, `${which}: \`fullAgainMs\``);
          let passed = 0;
          for (let i = 0; i < 20; i++) if ((await two.take(own)).admitted) passed++;
          const drained = (clock.now() - look.sentAt) / millisecondsPerUnit(own);
          expectBetween(passed, 0, Math.floor(10 + drained), `${which}: how many of 20 passed`);
          await clock.jump(longest);
          const all = await one.check({ ...own, units: 10 });
          expectSame(all.admitted, true, `${which}, a period later: \`admitted\` for 10`);
        }
      }
    },
  }),

  defineStoreTest({
    name: "a clock that is moved goes on running from there",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const limit = rateAtPace(1, 20);
      await clock.jump(HOUR_MS);
      await one.check(limit);
      await waitInRealTime(25);
      const message =
        "1 in 20 ms was still used after 25 ms. Does the clock stand still? `moveClock` moves it, and then it has to run on";
      expectTrue((await two.check(limit)).admitted, message);
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back, open work stays open and can end",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      for (const { what, limit } of everyKindWithPlaces(2, HOUR_MS)) {
        const work = await one.check({ ...limit, units: 2 });
        await clock.jump(-HOUR_MS);
        expectSame(
          await one.renew([{ work, limit: { ...limit, units: 2 } }]),
          [],
          `${what}: which places were gone`,
        );
        expectSame((await two.check(limit)).admitted, false, `${what}, 2 of 2 open: \`admitted\``);
        await one.finish(work, 0);
        expectSame(await two.left(limit), 2, `${what}: what is left when they have ended`);
      }
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back, a place that nobody renews still ends after its time",
    needs: [Need.SHARED_STORE, Need.MOVABLE_CLOCK],
    test: async ({ processes: [died, other], clock }) => {
      for (const { what, limit } of everyKindWithPlaces(2, HOUR_MS)) {
        await died.check({ ...limit, units: 2 }, MINUTE_MS);
        await clock.jump(-2 * HOUR_MS);
        const which = `${what}, 2 of 2 open for a minute, and the clock back by 2 hours`;
        // Only now a store can see that its clock went back, so the minute may begin anew.
        const refused = await other.check(limit);
        expectSame(refused.admitted, false, `${which}: \`admitted\``);
        await clock.waitSince(refused, MINUTE_MS / 2);
        expectSame((await other.check(limit)).admitted, false, `${which}, half a minute later`);
        // From then on a lost attempt is a failure, for as long as failures count.
        const failedForMs = limit.kind === LimitKind.FAILURES ? HOUR_MS + limit.groupMs : 0;
        await clock.waitSince(refused, MINUTE_MS + failedForMs + CLOCK_MARGIN_MS);
        expectTrue(
          (await other.check(limit)).admitted,
          `${which}: nobody gets in after that minute`,
        );
      }
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back, whoever only looks sees the time get shorter",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const paused = exactRate(60, MINUTE_MS);
      const block = { firstMs: 2 * MINUTE_MS, mostMs: 2 * MINUTE_MS };
      const cases = [
        ...everyCountOverTime(10, MINUTE_MS),
        ...everyCountOverTime(5, MINUTE_MS, { block }).map(({ what, limit }) => ({
          what: `${what}, with a block`,
          limit,
        })),
        { what: "a pause", limit: paused },
      ];
      for (const { what, limit } of cases) {
        if (limit === paused) await one.pause(limit, 30_000);
        else await one.take({ ...limit, units: limit.size });
        if (limit.block !== undefined) {
          await one.check(limit);
          // Then only the block is left.
          await clock.jump(1.5 * MINUTE_MS);
        }
        await clock.jump(-HOUR_MS);
        const { room, waitMs } = await two.inspect(limit);
        const which = `${what}, used up, and the clock back by an hour`;
        expectSame(room, false, `${which}: \`room\``);
        await clock.jump(Number(waitMs) + 1);
        // Nobody has asked with a check since the clock went back.
        expectSame(
          (await two.inspect(limit)).room,
          true,
          `${which}, after the time told: \`room\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back, whoever only looks sees a place end that nobody renews",
    needs: [Need.SHARED_STORE, Need.MOVABLE_CLOCK],
    test: async ({ processes: [died, other], clock }) => {
      const limit = openWork(2);
      await died.check({ ...limit, units: 2 }, MINUTE_MS);
      await clock.jump(-2 * HOUR_MS);
      const which = "2 of 2 open for a minute, and the clock back by 2 hours";
      const look = await other.inspect(limit);
      expectSame(look.room, false, `${which}: \`room\``);
      await clock.waitSince(look, MINUTE_MS + CLOCK_MARGIN_MS);
      expectSame((await other.inspect(limit)).room, true, `${which}, a minute later: \`room\``);
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back between a request and its correction, others lose nothing",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const limit = exactRate(10_000, MINUTE_MS, { groupMs: 500 });
      const work = await one.check({ ...limit, units: 4000 });
      await clock.jump(-40_000);
      await two.check({ ...limit, units: 3000 });
      await clock.jump(20_000);
      await two.check({ ...limit, units: 3000 });
      await one.finish(work, 0);
      // A store may not know any more which charge is meant, and then it keeps the 4,000.
      const which = "4,000 given back beside twice 3,000 of others";
      expectBetween(await two.left(limit), 0, 4000, `${which}: what is left`);
      await clock.jump(50_000);
      expectSame(await two.left(limit), 7000, `${which}: what is left when only the last count`);
      await clock.jump(MINUTE_MS);
      expectSame(await two.left(limit), 10_000, `${which}: what is left a minute later`);
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back, the end of a pause goes with it",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      for (const limit of [exactRate(60, MINUTE_MS), rateAtPace(60, MINUTE_MS)]) {
        const pause = await one.pause(limit, 30_000);
        await clock.jump(-HOUR_MS);
        const refused = await two.check(limit);
        const [least, most] = timeLeft(30_000, pause, refused);
        const { waitMs } = refused.first;
        const slack = refused.answeredAt - pause.sentAt;
        expectBetween(waitMs, least, most + slack, `${limit.name}, paused for 30 s: \`waitMs\``);
        await clock.jump(Number(waitMs) + 1);
        const passed = [await two.check(limit), await two.check(limit)].map(
          ({ admitted }) => admitted,
        );
        expectSame(
          passed,
          [true, false],
          `${limit.name}, two requests after the pause: \`admitted\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "when the clock of the store jumps ahead by a day, all of a minute is there again",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      for (const { what, limit } of everyCountOverTime(10, MINUTE_MS)) {
        await one.take({ ...limit, units: 10 });
        await clock.jump(24 * HOUR_MS);
        const next = await two.check({ ...limit, units: 10 });
        expectSame(next.admitted, true, `${what}, 10 of 10 a day later: \`admitted\``);
      }
    },
  }),
];
