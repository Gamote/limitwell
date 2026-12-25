import { LimitKind } from "../../limits/limit.js";
import { expectBetween, expectSame, expectTrue, KNOW_CALLS_AGAIN } from "./expect.js";
import {
  bothFailures,
  bothRates,
  everyKind,
  everyKindWithoutPlaces,
  everyKindWithPlaces,
  exactRate,
  openWork,
  rateAtPace,
} from "./limits.js";
import { defineStoreTest, Need } from "./store-test.js";
import { DAY_MS, expectInTime, HOUR_MS, timeLeft } from "./time.js";

export const repeatedCallTests = [
  defineStoreTest({
    name: "a check that arrives twice counts once, and is admitted again",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two] }) => {
      // The second round has the numbers of a process that has run for months.
      for (const from of [0, 5_000_000_000]) {
        one.countCallsFrom(from);
        for (const { what, limit } of everyKind(5, HOUR_MS)) {
          const own = { ...limit, key: `${limit.key}-${from}`, units: 3 };
          const first = await one.check(own);
          const which = `${what}, check ${first.number}`;
          for (const time of ["second", "third"]) {
            // By now there would be no room for it.
            const again = await one.repeatCheck(first);
            const answer = [again.admitted, again.first.charged];
            expectSame(
              answer,
              [true, true],
              `${which}, the ${time} time: \`admitted\` and \`charged\``,
              KNOW_CALLS_AGAIN,
            );
            const left = await two.left(own);
            expectSame(left, 2, `${which}: what is left after the ${time} time`, KNOW_CALLS_AGAIN);
          }
          const last = await one.repeatCheck(first);
          await one.finish(last, 0);
          expectSame(await two.left(own), 5, `${which}: what is left when its work has ended`);
        }
      }
    },
  }),

  defineStoreTest({
    name: "a check that was refused and arrives again is decided anew",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKind(1, HOUR_MS)) {
        const other = await two.check(limit);
        const refused = await one.check(limit);
        await two.finish(other, 0);
        const again = await one.repeatCheck(refused);
        expectSame(
          [refused.admitted, again.admitted],
          [false, true],
          `${what}, before and after there was room: \`admitted\``,
        );
        expectSame(await two.left(limit), 0, `${what}: what is left after it was let in`);
      }
    },
  }),

  defineStoreTest({
    name: "a check that arrives again 110 seconds later still counts once",
    needs: [Need.SHARED_STORE, Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const limit = rateAtPace(100, DAY_MS, { units: 10 });
      const first = await one.check(limit);
      await clock.waitFor(110_000);
      const again = await one.repeatCheck(first);
      expectSame([again.admitted, again.first.charged], [true, true], "`admitted` and `charged`");
      const left = await two.left(limit);
      expectSame(left, 90, "what is left of 100 after 10 arrived twice", KNOW_CALLS_AGAIN);
    },
  }),

  defineStoreTest({
    name: "a check that arrives twice says which limits were charged the first time",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two] }) => {
      const strict = rateAtPace(5, HOUR_MS);
      const watching = openWork(1, { enforced: false });
      const charged = await one.check([strict, watching]);
      const again = await one.repeatCheck(charged);
      const full = again.limits.map((limit) => limit.charged);
      expectSame(
        full,
        [true, true],
        "both were charged, and the one that watches is full now: `charged`",
        KNOW_CALLS_AGAIN,
      );
      const second = await two.check([strict, watching]);
      await one.finish(charged);
      const later = await two.repeatCheck(second);
      const roomy = later.limits.map((limit) => limit.charged);
      expectSame(
        roomy,
        [true, false],
        "only one was charged, and the one that watches has room now: `charged`",
        KNOW_CALLS_AGAIN,
      );
    },
  }),

  defineStoreTest({
    name: "when a check arrived twice, a correction takes nothing from others",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two], clock }) => {
      const exactly = async () => {
        const limit = exactRate(100, 400, { groupMs: 50 });
        const first = await one.check({ ...limit, units: 40 });
        await clock.waitFor(120);
        const again = await one.repeatCheck(first);
        const other = await two.check({ ...limit, units: 60 });
        await one.finish(again, 0);
        const given = await two.inspect({ ...limit, units: 0 });
        expectInTime(400, other, given);
        expectSame(
          given.left,
          40,
          "a rate that counts exactly: what is left when 40 were given back",
          KNOW_CALLS_AGAIN,
        );
        await two.check({ ...limit, units: 40 });
        await clock.waitSince(first, 400 + limit.groupMs + 6);
        const look = await two.inspect({ ...limit, units: 0 });
        expectInTime(400, other, look);
        expectSame(
          look.left,
          0,
          "a rate that counts exactly: what is left when the time of the first is over",
        );
      };
      const atPace = async () => {
        const limit = rateAtPace(100, 500);
        const first = await one.check({ ...limit, units: 60 });
        const other = await two.check({ ...limit, units: 40 });
        const again = await one.repeatCheck(first);
        await clock.waitSince(first, 310);
        await one.finish(again, 0);
        const look = await two.inspect({ ...limit, units: 0 });
        const drained = (look.answeredAt - first.sentAt) / 5;
        const what =
          "a rate at a pace: what is left when 60 were given back after they had drained";
        expectBetween(look.left, 0, drained + 1, what);
        expectSame(other.admitted, true, "the test itself: the other request passed");
      };
      await clock.runAll([exactly, atPace], (work) => work());
    },
  }),

  defineStoreTest({
    name: "a correction that arrives twice counts once, and can be corrected again",
    needs: [Need.CAN_FAIL],
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithoutPlaces(1000, HOUR_MS)) {
        for (const [cost, next] of [
          [4, 9],
          [30, 2],
          [500, 20],
          [3000, 40],
        ] as const) {
          const own = { ...limit, key: `${limit.key}-${cost}`, units: 10 };
          const work = await one.check(own);
          await two.check({ ...own, units: 100 });
          const corrected = await one.finish(work, cost);
          await one.repeatFinish(corrected);
          const which = `${what}, 10 corrected to ${cost} twice`;
          expectSame(
            await two.left(own),
            Math.max(0, 900 - cost),
            `${which}: what is left beside 100 of others`,
            KNOW_CALLS_AGAIN,
          );
          await one.finish(work, next);
          expectSame(await two.left(own), 900 - next, `${which} and then to ${next}: what is left`);
        }
      }
    },
  }),

  defineStoreTest({
    name: "a correction that arrives again 110 seconds later still counts once",
    needs: [Need.CAN_FAIL, Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const limit = rateAtPace(100, DAY_MS, { units: 10 });
      const corrected = await one.finish(await one.check(limit), 30);
      await clock.waitFor(110_000);
      await one.repeatFinish(corrected);
      const left = await two.left(limit);
      expectSame(left, 70, "what is left of 100 after 10 became 30 twice", KNOW_CALLS_AGAIN);
    },
  }),

  defineStoreTest({
    name: "the end of work that arrives twice ends one place, and counts one failure",
    needs: [Need.CAN_FAIL],
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithPlaces(5, HOUR_MS)) {
        const work = await one.check(limit);
        await one.check(limit);
        const ended = await one.finish(work, 1);
        const left = await two.left(limit);
        await one.repeatFinish(ended);
        const again = await two.left(limit);
        expectSame(again, left, `${what}: what is left after the second time`, KNOW_CALLS_AGAIN);
        expectSame(
          left,
          limit.kind === LimitKind.CONCURRENCY ? 4 : 3,
          `${what}: what is left after the first time`,
        );
      }
    },
  }),

  defineStoreTest({
    name: "a reset that arrives twice forgets nothing that came since, and answers the same",
    test: async ({ processes: [one, two] }) => {
      const kinds = [...everyKindWithoutPlaces(5, HOUR_MS), ...bothFailures(5, HOUR_MS)];
      for (const { what, limit } of kinds) {
        for (const used of [0, 5]) {
          const own = { ...limit, key: `${limit.key}-${used}` };
          const which = `${what}, a reset of ${used} that arrives twice, with 3 used in between`;
          if (used > 0) await two.take({ ...own, units: used });
          const first = await one.sendReset(own);
          await two.take({ ...own, units: 3 });
          const again = await one.repeatReset(first);
          const left = await two.left(own);
          expectSame(left, 2, `${which}: what is left of 5`, KNOW_CALLS_AGAIN);
          const answers = [first.found, again.found];
          expectSame(answers, [used > 0, used > 0], `${which}: both answers`, KNOW_CALLS_AGAIN);
          expectSame(await one.reset(own), true, `${which}, and then another reset: its answer`);
          await two.take({ ...own, units: 1 });
          await one.repeatReset(first);
          expectSame(
            await two.left(own),
            4,
            `${which}, another reset, 1 used, and the first reset once more: what is left`,
            KNOW_CALLS_AGAIN,
          );
        }
      }
    },
  }),

  defineStoreTest({
    name: "a pause that arrives twice begins once, also when its first try comes last",
    test: async ({ processes: [one, two], clock }) => {
      const tries = [
        { ms: HOUR_MS, againMs: HOUR_MS, laterMs: 50 },
        { ms: 5000, againMs: HOUR_MS, laterMs: 0 },
      ];
      const runs = bothRates(10, 1000).flatMap(({ what, limit }) =>
        tries.map((run) => ({ ...run, what, limit: { ...limit, key: `${limit.key}-${run.ms}` } })),
      );
      await clock.runAll(runs, async ({ what, limit, ms, againMs, laterMs }) => {
        const pause = await one.pause(limit, ms);
        await clock.waitSince(pause, laterMs);
        await one.repeatPause(pause, againMs);
        const look = await two.inspect(limit);
        const [, most] = timeLeft(ms, pause, look);
        const which = `${what}, a pause of ${ms} ms that arrives again, for ${againMs} ms`;
        const told = `${which}: \`waitMs\` is ${look.waitMs}, and not ${Math.ceil(most)} at most`;
        expectTrue(Number(look.waitMs) <= most, `${told}. ${KNOW_CALLS_AGAIN}`);
        await two.reset(limit);
        await one.repeatPause(pause);
        const left = await two.left(limit);
        expectSame(
          left,
          10,
          `${which}, and once more after a reset: what is left`,
          KNOW_CALLS_AGAIN,
        );
      });
    },
  }),

  defineStoreTest({
    name: "a reset and a pause that arrive again 110 seconds later still change nothing",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const limit = rateAtPace(100, DAY_MS, { units: 10 });
      const pause = await one.pause(limit, 1000);
      const reset = await one.sendReset(limit);
      await two.check(limit);
      await clock.waitFor(110_000);
      await one.repeatReset(reset);
      await one.repeatPause(pause);
      const left = await two.left(limit);
      expectSame(left, 90, "what is left of 100 after 10, a reset and a pause", KNOW_CALLS_AGAIN);
    },
  }),
];
