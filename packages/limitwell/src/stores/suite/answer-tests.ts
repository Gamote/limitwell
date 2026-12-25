import { LimitKind } from "../../limits/limit.js";
import { NEVER } from "../store.js";
import { expectBetween, expectSame, expectTrue } from "./expect.js";
import {
  bothFailures,
  everyCountOverTime,
  everyKind,
  everyKindWithoutPlaces,
  exactFailures,
  exactRate,
  openWork,
  rateAtPace,
} from "./limits.js";
import type { Checked } from "./store-process.js";
import { defineStoreTest } from "./store-test.js";
import { expectInTime, HOUR_MS, timeLeft } from "./time.js";

export const answerTests = [
  defineStoreTest({
    name: "a request for more than a limit can ever hold is told NEVER, and only such a one",
    test: async ({ processes: [one] }) => {
      for (const { what, limit } of everyKind(3, HOUR_MS)) {
        const tooMuch = await one.check({ ...limit, units: 4 });
        expectSame([tooMuch.admitted, tooMuch.first.waitMs], [false, NEVER], `${what}, 4 of 3`);
        const looked = await one.inspect({ ...limit, units: 4 });
        expectSame([looked.room, looked.waitMs], [false, NEVER], `${what}, 4 of 3, looked at`);
        const nothing = await one.check({ ...limit, key: `${limit.key}-0`, size: 0 });
        expectSame([nothing.admitted, nothing.first.waitMs], [false, NEVER], `${what}, 1 of 0`);
        expectSame((await one.check({ ...limit, units: 3 })).admitted, true, `${what}, 3 of 3`);
        const full = await one.check({ ...limit, units: 3 });
        expectSame(full.first.waitMs === NEVER, false, `${what}, 3 more of 3: \`waitMs\` is NEVER`);
      }
    },
  }),

  defineStoreTest({
    name: "a limit that only watches decides nothing, and is charged only when every limit has room",
    test: async ({ processes: [one] }) => {
      for (const { what, limit } of everyKind(1, HOUR_MS, { enforced: false })) {
        const strict = exactRate(3, HOUR_MS, { key: `strict-${what.replaceAll(" ", "-")}` });
        const roomy = { ...limit, key: `${limit.key}-roomy`, size: 9 };
        const asked = [limit, strict, roomy];
        const left = async () => (await Promise.all(asked.map((own) => one.left(own)))).join(" ");
        const pass = async (which: string, expected: boolean, then: string) => {
          expectSame(
            (await one.check(asked)).admitted,
            expected,
            `${what}, ${which}: \`admitted\``,
          );
          expectSame(await left(), then, `${what}, ${which}: left at watching, strict, watching`);
        };
        await pass("all have room", true, "0 2 8");
        await pass("the first that watches is full", true, "0 1 8");
        await one.check({ ...strict, units: 1 });
        await pass("the strict one is full too", false, "0 0 8");
        const tooMuch = await one.check({ ...roomy, units: 10 });
        const told = [tooMuch.admitted, tooMuch.first.charged, tooMuch.first.waitMs];
        expectSame(told, [true, false, NEVER], `${what}, 10 of 9 where the limit only watches`);
      }
    },
  }),

  defineStoreTest({
    name: "no time is told while only open places are in the way, and one as soon as there are others",
    test: async ({ processes: [one, two] }) => {
      const open = openWork(2, { units: 2 });
      await one.check(open);
      expectSame((await two.check(open)).first.waitMs, undefined, "open work: `waitMs`");
      for (const { what, limit } of bothFailures(3, HOUR_MS)) {
        const attempts = [await one.check(limit), await one.check(limit)];
        const undecided = await two.check({ ...limit, units: 2 });
        expectSame(
          undecided.first.waitMs,
          undefined,
          `${what}, two attempts still run: \`waitMs\``,
        );
        for (const attempt of attempts) await one.finish(attempt, 1);
        const failed = await two.check({ ...limit, units: 2 });
        const type = typeof failed.first.waitMs;
        expectSame(type, "number", `${what}, both attempts have failed: the type of \`waitMs\``);
      }
    },
  }),

  defineStoreTest({
    name: "an answer has a mark only for a limit where something was charged",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKind(1, HOUR_MS)) {
        const watching = { ...limit, key: `${limit.key}-watching`, enforced: false };
        await one.check(watching);
        const passed = await one.check([limit, watching]);
        expectSame(passed.limits[1]?.mark, "", `${what}, full, where it only watches: \`mark\``);
        const refused = await two.check([limit, watching]);
        expectSame(
          refused.limits.map(({ mark }) => mark),
          ["", ""],
          `${what}, refused: \`mark\` at both limits`,
        );
        const looks = await two.inspectAll([limit, { ...limit, key: `${limit.key}-unused` }]);
        expectSame(
          looks.map(({ mark }) => mark),
          ["", ""],
          `${what}, looked at when full and when unused: \`mark\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "a request that takes nothing passes and changes nothing, and what it costs in the end counts",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKind(4, HOUR_MS)) {
        await one.check(limit);
        const nothing = await two.check({ ...limit, units: 0 });
        expectSame(
          [nothing.admitted, nothing.first.left],
          [true, 3],
          `${what}: \`admitted\` and \`left\``,
        );
        await two.finish(nothing);
        expectSame(await one.left(limit), 3, `${what}: what is left afterwards`);
      }
      for (const { what, limit } of everyKindWithoutPlaces(4, HOUR_MS)) {
        const own = { ...limit, key: `${limit.key}-later` };
        const work = await one.check({ ...own, units: 0 });
        expectSame(work.first.charged, true, `${what}, a request that takes nothing: \`charged\``);
        await one.finish(work, 3);
        expectSame(await two.left(own), 1, `${what} of 4: what is left when it cost 3 in the end`);
      }
    },
  }),

  defineStoreTest({
    name: "looking at a count changes nothing, and says what a check would",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKind(5, HOUR_MS)) {
        await one.finish(await one.check({ ...limit, units: 2 }), 2);
        const taken = await one.check({ ...limit, units: 1 });
        const left = limit.kind === LimitKind.CONCURRENCY ? 4 : 2;
        for (let i = 1; i <= 30; i++)
          expectSame(await two.left(limit), left, `${what}, look ${i}: \`left\``);
        const much = { ...limit, units: left + 1 };
        const looked = await two.inspect(much);
        const checked = await two.check(much);
        expectSame(looked.room, checked.admitted, `${what}: \`room\` for ${much.units}, looked at`);
        const type = typeof checked.first.waitMs;
        expectSame(typeof looked.waitMs, type, `${what}: the type of \`waitMs\`, looked at`);
        await one.finish(taken, 1);
        expectSame(
          (await two.inspect({ ...limit, units: 1 })).room,
          true,
          `${what}: \`room\` for 1`,
        );
      }
    },
  }),

  defineStoreTest({
    name: "100 counts can be looked at in one call, and are answered in the order asked",
    test: async ({ processes: [one, two] }) => {
      const kinds = everyKind(9, HOUR_MS);
      const limits = Array.from({ length: 100 }, (_, i) => {
        const { limit } = kinds[i % kinds.length] ?? { limit: openWork(9) };
        return { ...limit, key: `${limit.key}-${i}`, units: i % 10 };
      });
      await Promise.all(limits.map((limit) => one.check(limit)));
      const looks = await two.inspectAll(limits.map((limit) => ({ ...limit, units: 0 })));
      const expected = limits.map(({ units }) => 9 - units);
      expectSame(
        looks.map(({ left }) => left),
        expected,
        "what is left at each",
      );
    },
  }),

  defineStoreTest({
    name: "it is told when nothing is used any more",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyCountOverTime(10, HOUR_MS)) {
        const { counted } = await one.take({ ...limit, units: 5 });
        const look = await two.inspect(limit);
        const lasts = limit.countsForMs > 0 ? HOUR_MS : HOUR_MS / 2;
        const [least, most] = timeLeft(lasts, counted, look);
        expectBetween(look.fullAgainMs, least, most, `${what}, 5 of 10 used: \`fullAgainMs\``);
        const unused = await two.inspect({ ...limit, key: `${limit.key}-unused` });
        expectSame(unused.fullAgainMs, 0, `${what}, nothing used: \`fullAgainMs\``);
      }
    },
  }),

  defineStoreTest({
    name: "with `tellFrees`, a refusal says when how many units stop counting, soonest first",
    test: async ({ processes: [one, two], clock }) => {
      const limit = exactRate(10, 200, { tellFrees: true });
      const charges = [];
      for (const units of [2, 3, 5]) {
        charges.push(await one.check({ ...limit, units }));
        await clock.waitFor(5); // those that end at the same moment may be told as one
      }
      const refused = await two.check({ ...limit, units: 4 });
      const look = await two.inspect({ ...limit, units: 4 });
      expectInTime(200, charges[0] as Checked, look);
      for (const answer of [{ ...refused, ...refused.first }, look]) {
        const units = answer.frees?.map(([, units]) => units);
        expectSame(units, [2, 3, 5], "the units in `frees`");
        for (const [i, charge] of charges.entries()) {
          const [least, most] = timeLeft(200, charge, answer);
          const what = `the time of entry ${i + 1} in \`frees\``;
          expectBetween(answer.frees?.[i]?.[0], least, most + limit.groupMs, what);
        }
      }
      let free = 0;
      for (const [ms, units] of look.frees ?? []) {
        free += units;
        await clock.waitSince(look, ms);
        const what = `what is left after ${ms} ms, as \`frees\` told`;
        expectBetween(await one.left(limit), free, 10, what);
      }
      const other = await two.check([rateAtPace(5, HOUR_MS), exactFailures(5, HOUR_MS)]);
      expectSame(
        other.limits.map(({ frees }) => frees),
        [undefined, undefined],
        "`frees`, not asked for",
      );
    },
  }),
  defineStoreTest({
    name: "what an app should know about the store is a list of sentences, if there is anything",
    test: async ({ processes: [one] }) => {
      // An app never hears that this failed: it is asked again after each answer of the store.
      const notices = await one.findNotices();
      const areSentences =
        Array.isArray(notices) && notices.every((notice) => typeof notice === "string");
      expectTrue(areSentences, "findNotices() has to answer with a list of sentences");
    },
  }),
];
