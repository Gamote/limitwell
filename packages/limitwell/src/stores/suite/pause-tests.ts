import type { StoreLimit } from "../store.js";
import { expectBetween, expectSame, expectTrue } from "./expect.js";
import { bothRates, millisecondsPerUnit } from "./limits.js";
import type { StoreProcess } from "./store-process.js";
import { defineStoreTest } from "./store-test.js";
import { CLOCK_MARGIN_MS, expectInTime, type Span, type TestClock, timeLeft } from "./time.js";

export const pauseTests = [
  defineStoreTest({
    name: "a pause holds for every process, and a shorter one doesn't shorten it",
    test: async ({ processes: [one, two, three], clock }) => {
      const orders = [
        [250, 20],
        [20, 250],
      ];
      for (const pauses of orders) {
        await clock.runAll(bothRates(10, 1000), async ({ what, limit }) => {
          const own = { ...limit, key: `${limit.key}-${pauses[0]}` };
          const which = `${what}, paused for ${pauses.join(" and ")} ms`;
          await three.check(own);
          const spans = [];
          for (const ms of pauses) spans.push(await one.pause(own, ms));
          const longest = spans[pauses.indexOf(250)] as Span;
          expectInTime(250, longest, spans[1] as Span);
          for (const process of [one, two]) {
            const refused = await process.check(own);
            expectInTime(250, longest, refused);
            const [least, most] = timeLeft(250, longest, refused);
            const told = refused.admitted ? 0 : refused.first.waitMs;
            expectBetween(told, least, most, `${which}: \`waitMs\``);
            const look = await process.inspect({ ...own, units: 0 });
            expectInTime(250, longest, look);
            expectSame(look.left, 0, `${which}: \`left\``);
          }
          await clock.waitFor(30);
          const later = await two.check(own);
          expectInTime(250, longest, later);
          expectSame(later.admitted, false, `${which}, 30 ms later: \`admitted\``);
          const { first } = later;
          await clock.waitAsTold(first.waitMs);
          expectTrue(
            (await two.check(own)).admitted,
            `${which}: waited ${first.waitMs} ms as told, and was refused`,
          );
        });
      }
    },
  }),

  defineStoreTest({
    name: "in a pause the times that are told are right, also when what is used takes longer to go",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(bothRates(10, 300), async ({ what, limit }) => {
        const all = await one.check({ ...limit, units: 10 });
        const pause = await one.pause(limit, 40);
        const which = `${what}, 10 of 10 used and a pause of 40 ms`;
        let told: unknown = 0;
        for (const [moment, sinceMs] of [
          ["in the pause", 0],
          ["after the pause", 40 + CLOCK_MARGIN_MS],
        ] as const) {
          await clock.waitSince(pause, sinceMs);
          const refused = await two.check({ ...limit, units: 5 });
          // Counted exactly, all 10 end together. At a pace, 5 of them have to drain.
          const goneAfter = limit.countsForMs || 5 * 30;
          expectInTime(goneAfter, all, refused);
          const [least, most] = timeLeft(goneAfter, all, refused);
          const [, pauseEnds] = timeLeft(40, pause, refused);
          told = refused.admitted ? 0 : refused.first.waitMs;
          const longest = Math.max(most + limit.groupMs, pauseEnds);
          expectBetween(told, least, longest, `${which}, ${moment}: \`waitMs\` for 5`);
        }
        await clock.waitAsTold(told);
        const again = await two.check({ ...limit, units: 5 });
        expectTrue(again.admitted, `${which}: waited ${told} ms as told, and was refused`);
      });
      await clock.runAll(bothRates(10, 300), async ({ what, limit }) => {
        const own = { ...limit, key: `${limit.key}-full` };
        await one.check({ ...own, units: 10 });
        const pause = await one.pause(own, 40);
        const look = await two.inspect(own);
        const [, most] = timeLeft(40 + 300, pause, look);
        const { fullAgainMs } = look;
        expectBetween(fullAgainMs, 0, most, `${what}, a pause of 40 ms: \`fullAgainMs\``);
        await clock.waitAsTold(fullAgainMs);
        const which = `${what}, a pause of 40 ms: what is left after the ${fullAgainMs} ms of \`fullAgainMs\``;
        expectSame(await two.left(own), 10, which);
      });
    },
  }),

  defineStoreTest({
    name: "after a pause one request passes, whatever it costs and was given back, and then one after the other",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(bothRates(100, 400), async ({ what, limit }) => {
        const asked = { ...limit, units: 40 };
        const earlier = [await one.check(asked), await one.check(asked)];
        const pause = await one.pause(limit, 120);
        for (const work of earlier) await one.finish(work, 0);
        await expectOneAfterTheOther(clock, two, asked, { ...pause, lastsMs: 120 }, what);
      });
      await clock.runAll(bothRates(5, 500), async ({ what, limit }) => {
        const own = { ...limit, key: `${limit.key}-unused` };
        const pause = { ...(await one.pause(own, 100)), lastsMs: 100 };
        await expectOneAfterTheOther(
          clock,
          two,
          own,
          pause,
          `${what}, where nothing was used before`,
        );
      });
    },
  }),

  defineStoreTest({
    name: "after a pause one after the other passes, also when a correction comes before the first",
    test: async ({ processes: [one, two], clock }) => {
      const runs = bothRates(100, 6000).flatMap(({ what, limit }) =>
        [
          { cost: 10, units: 1 },
          { cost: 0, units: 40 },
        ].map((run) => ({ ...run, what, limit: { ...limit, key: `${limit.key}-${run.cost}` } })),
      );
      await clock.runAll(runs, async ({ what, limit, cost, units }) => {
        const work = await one.check({ ...limit, units: 40 });
        const pause = await one.pause(limit, 80);
        await clock.waitSince(pause, 100);
        await one.finish(work, cost);
        const which = `${what}, 40 turned out as ${cost} after a pause`;
        const first = await two.check({ ...limit, units });
        expectTrue(first.admitted, `${which}: the first, of ${units}, was refused`);
        let later = 0;
        for (let i = 0; i < 20; i++) {
          const next = await two.check(limit);
          if (!next.admitted) continue;
          later++;
          const since = next.answeredAt - pause.sentAt - 80 + CLOCK_MARGIN_MS;
          expectTrue(
            later <= since / millisecondsPerUnit(limit),
            `${which}: ${later} more passed within ${Math.round(since)} ms after it`,
          );
        }
      });
    },
  }),
];

interface Pause extends Span {
  readonly lastsMs: number;
}

/** During a pause: the first passes when it was told, and the second when the units of the first have drained. */
async function expectOneAfterTheOther(
  clock: TestClock,
  process: StoreProcess,
  asked: StoreLimit,
  pause: Pause,
  what: string,
): Promise<void> {
  const paused = await process.check(asked);
  expectInTime(pause.lastsMs, pause, paused);
  expectSame(paused.admitted, false, `${what}, in the pause: \`admitted\``);
  await clock.waitAsTold(paused.first.waitMs);
  const first = await process.check(asked);
  const message = `${what}: waited ${paused.first.waitMs} ms for the end of the pause as told, and was refused`;
  expectTrue(first.admitted, message);
  const second = await process.check(asked);
  const drains = asked.units * millisecondsPerUnit(asked);
  // It drains from the end of the pause on, and the first may have come a moment after that.
  const [least] = timeLeft(pause.lastsMs + drains, pause, second);
  const [, most] = timeLeft(drains, first, second);
  const told = second.admitted ? 0 : second.first.waitMs;
  expectBetween(told, least, most, `${what}, right after the first: \`waitMs\``);
  if (second.admitted) return;
  await clock.waitAsTold(second.first.waitMs);
  const third = await process.check(asked);
  expectTrue(
    third.admitted,
    `${what}: waited ${second.first.waitMs} ms after the first as told, and was refused`,
  );
}
