import { LimitKind } from "../../limits/limit.js";
import type { StoreLimit } from "../store.js";
import { expectBetween, expectSame, expectTrue } from "./expect.js";
import {
  bothFailures,
  bothRates,
  everyCountOverTime,
  exactRate,
  longQuota,
  millisecondsPerUnit,
  openWork,
  rateAtPace,
} from "./limits.js";
import { atOnce, type Checked, type StoreProcess, type Taken } from "./store-process.js";
import { defineStoreTest, Need } from "./store-test.js";
import {
  CLOCK_MARGIN_MS,
  expectInTime,
  HOUR_MS,
  ROUNDED_UP_MS,
  type Span,
  timeLeft,
} from "./time.js";

const MINUTE_MS = 60_000;
/** For tests that only read how long a block lasts, and don't wait for its end. */
const LONG_BLOCK = { firstMs: HOUR_MS, mostMs: 8 * HOUR_MS };

/** The last call that took something, and the one that was refused after it. The block began with one of the two. */
interface Blocked extends Span {
  readonly refused: Taken;
}

/** Takes all of a limit, one after the other, and once more, which is refused. */
async function useUp(process: StoreProcess, limit: StoreLimit): Promise<Blocked> {
  const first = await process.take(limit);
  let last = first;
  for (let taken = 1; taken < limit.size; taken++) last = await process.take(limit);
  const refused = await process.take(limit);
  if (refused.admitted) {
    expectInTime(limit.countsForMs || millisecondsPerUnit(limit), first.counted, refused);
    throw new Error(`${limit.size + 1} requests in a row were let in at a limit of ${limit.size}`);
  }
  return { refused, sentAt: last.counted.sentAt, answeredAt: refused.answeredAt };
}

export const blockTests = [
  defineStoreTest({
    name: "of 1,000 requests at the same moment as many pass as fit, and one block begins",
    test: async ({ processes }) => {
      const limits = everyCountOverTime(5, 10 * MINUTE_MS, { block: LONG_BLOCK });
      for (const { what, limit } of limits) {
        const all = await atOnce(1000, processes, (process) => process.take(limit));
        const refused = all.filter(({ admitted }) => !admitted);
        expectSame(all.length - refused.length, 5, `${what} of 5: how many of 1,000 passed`);
        const last = await processes[1].check(limit);
        for (const { first } of [...refused, last]) {
          // While attempts are still undecided, nobody knows a time.
          if (first.waitMs === undefined && limit.kind === LimitKind.FAILURES) continue;
          const which = `${what}, blocked for 1 hour`;
          expectBetween(first.waitMs, HOUR_MS / 2, HOUR_MS + ROUNDED_UP_MS, `${which}: \`waitMs\``);
        }
        expectSame(typeof last.first.waitMs, "number", `${what}, blocked: the type of \`waitMs\``);
      }
    },
  }),

  defineStoreTest({
    name: "a block ends when it was told to, however often somebody tries again, and then all of it is there",
    test: async ({ processes: [one, two], clock }) => {
      const block = { firstMs: 2000, mostMs: 8000 };
      await clock.runAll(everyCountOverTime(3, 900, { block }), async ({ what, limit }) => {
        const began = await useUp(one, limit);
        const which = `${what}, blocked for 2 seconds`;
        for (let i = 1; i <= 6; i++) {
          const refused = await two.check(limit);
          const look = await one.inspect(limit);
          expectInTime(2000, began, look);
          expectSame([refused.admitted, refused.first.left], [false, 0], `${which}, try ${i}`);
          for (const [call, { waitMs, fullAgainMs }] of [
            [refused, refused.first],
            [look, look],
          ] as const) {
            const [least, most] = timeLeft(2000, began, call);
            expectBetween(waitMs, least, most, `${which}, try ${i}: \`waitMs\``);
            expectBetween(fullAgainMs, least, most, `${which}, try ${i}: \`fullAgainMs\``);
          }
          expectSame([look.room, look.left], [false, 0], `${which}, look ${i}: \`room\`, \`left\``);
          await clock.waitFor(200);
        }
        // A look, since on a slow computer the block is over by now, and a check would count.
        const { waitMs } = await two.inspect(limit);
        await clock.waitAsTold(waitMs);
        const next = await two.check(limit);
        const now = [next.admitted, next.first.left];
        expectSame(now, [true, 2], `${which}: waited ${waitMs} ms as told, and asked again`);
      });
    },
  }),

  defineStoreTest({
    name: "each block is twice as long as the one before, up to the longest, and later a first one again",
    test: async ({ processes: [one, two], clock }) => {
      const block = { firstMs: 100, mostMs: 250 };
      await clock.runAll(everyCountOverTime(1, 60, { block }), async ({ what, limit }) => {
        let remembered: { readonly since: Span; readonly forMs: number } | undefined;
        for (const [i, lastsMs] of [100, 200, 250, 250, 100].entries()) {
          if (i === 4) await clock.waitFor(250 + CLOCK_MARGIN_MS);
          const began = await useUp(i % 2 === 0 ? one : two, limit);
          expectInTime(lastsMs, began, began.refused);
          if (i < 4 && remembered) expectInTime(remembered.forMs, remembered.since, began);
          remembered = { since: began, forMs: lastsMs + block.mostMs };
          const [least, most] = timeLeft(lastsMs, began, began.refused);
          const which = `${what}, blocks of 100 to 250 ms, number ${i + 1}`;
          expectBetween(began.refused.first.waitMs, least, most, `${which}: \`waitMs\``);
          await clock.waitAsTold(began.refused.first.waitMs);
        }
      });
    },
  }),

  defineStoreTest({
    name: "a block begins at a limit without room, whatever the others say, and they are charged nothing",
    test: async ({ processes: [one, two] }) => {
      const work = openWork(1);
      await one.check(work);
      for (const { what, limit } of bothRates(1, 10 * MINUTE_MS, { block: LONG_BLOCK })) {
        const others = [longQuota(5), rateAtPace(5, HOUR_MS, { key: "other" })] as const;
        await one.check(limit);
        await two.check([work, others[0], limit, others[1]]);
        const blocked = await one.check([limit, ...others]);
        const which = `${what}, full beside a full one`;
        expectBetween(
          blocked.first.waitMs,
          HOUR_MS / 2,
          HOUR_MS + ROUNDED_UP_MS,
          `${which}: \`waitMs\``,
        );
        const left = await Promise.all(others.map((other) => two.left(other)));
        expectSame(left, [5, 5], `${which}: what is left at two others that have room`);
      }
    },
  }),

  defineStoreTest({
    name: "no block begins for what can't fit, for another limit, for a look, or in a pause",
    test: async ({ processes: [one, two], clock }) => {
      const full = openWork(1);
      await one.check(full);
      await clock.runAll(bothRates(1, 100, { block: LONG_BLOCK }), async ({ what, limit }) => {
        const expectNone = async (which: string, own: StoreLimit, afterMs: number) => {
          await clock.waitFor(afterMs + limit.groupMs + CLOCK_MARGIN_MS);
          expectTrue((await two.check(own)).admitted, `${what}: ${which} began a block`);
        };
        const tooMuch = { ...limit, key: `${limit.key}-too-much` };
        await one.check({ ...tooMuch, units: 2 });
        await expectNone("2 of 1", tooMuch, 0);
        const other = { ...limit, key: `${limit.key}-other` };
        await one.check([other, full]);
        await expectNone("another limit without room", other, 0);
        const looked = { ...limit, key: `${limit.key}-looked` };
        await one.check(looked);
        for (let i = 0; i < 3; i++) await two.inspect(looked);
        await expectNone("a look where nothing was left", looked, 100);
        const { block: _, ...paused } = { ...limit, key: `${limit.key}-paused` };
        const pause = await one.pause(paused, 50);
        expectInTime(50, pause, await one.check({ ...paused, block: LONG_BLOCK }));
        await expectNone("a request in a pause", { ...paused, block: LONG_BLOCK }, 50);
      });
    },
  }),

  defineStoreTest({
    name: "a limit that only watches is asked without a block, so it begins none, and one that is there stays",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of bothRates(1, 10 * MINUTE_MS, { block: LONG_BLOCK })) {
        const { block: _, ...unblocked } = limit;
        const watching = { ...unblocked, enforced: false };
        await one.check(watching);
        for (const [which, asked, [least, most]] of [
          ["while it only watches", watching, [0, 10 * MINUTE_MS]],
          ["with a block of 1 hour", limit, [HOUR_MS / 2, HOUR_MS]],
          ["while it only watches again", watching, [0, 10 * MINUTE_MS]],
          ["with the block that is there", limit, [HOUR_MS / 2, HOUR_MS]],
        ] as const) {
          const { admitted, first } = await two.check(asked);
          expectSame(admitted, !asked.enforced, `${what}, full, ${which}: \`admitted\``);
          const latest = most + limit.groupMs + ROUNDED_UP_MS;
          expectBetween(first.waitMs, least, latest, `${what}, full, ${which}: \`waitMs\``);
        }
      }
    },
  }),

  defineStoreTest({
    name: "at failures the one that fills the limit begins the block, and right or undecided attempts begin none",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of bothFailures(3, 10 * MINUTE_MS, { block: LONG_BLOCK })) {
        await one.take({ ...limit, units: 2 });
        const right = await one.check(limit);
        const waiting = await two.check(limit);
        expectSame(waiting.first.waitMs, undefined, `${what}, one attempt still runs: \`waitMs\``);
        await one.finish(right, 0);
        const wrong = await two.check(limit);
        expectSame(wrong.admitted, true, `${what}, 2 of 3 and a right one: \`admitted\``);
        const failed = await two.finish(wrong, 1);
        const look = await one.inspect(limit);
        const [least, most] = timeLeft(HOUR_MS, failed, look);
        expectSame([look.room, look.left], [false, 0], `${what}, 3 of 3: \`room\` and \`left\``);
        expectBetween(look.waitMs, least, most, `${what}, 3 of 3, blocked for 1 hour: \`waitMs\``);
      }
    },
  }),

  defineStoreTest({
    name: "an attempt that fails during a block doesn't make it longer",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of bothFailures(2, 10 * MINUTE_MS, { block: LONG_BLOCK })) {
        const larger = { ...limit, size: 3 };
        const attempts = [
          await one.check(larger),
          await one.check(larger),
          await one.check(larger),
        ];
        for (const attempt of attempts.slice(0, 2)) await one.finish(attempt, 1);
        const { first } = await two.check(limit);
        const which = `${what}, lowered from 3 to 2 while 3 attempts ran`;
        expectBetween(
          first.waitMs,
          0,
          HOUR_MS + ROUNDED_UP_MS,
          `${which}, and 2 failed: \`waitMs\``,
        );
        await one.finish(attempts[2] as Checked, 1);
        const later = await two.inspect(limit);
        expectBetween(
          later.waitMs,
          0,
          HOUR_MS + ROUNDED_UP_MS,
          `${which}, and all failed: \`waitMs\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "a block lasts until nothing is used any more, when that takes longer",
    test: async ({ processes: [one, two], clock }) => {
      const block = { firstMs: 30, mostMs: 60 };
      await clock.runAll(everyCountOverTime(2, 240, { block }), async ({ what, limit }) => {
        const began = await useUp(one, limit);
        const { waitMs } = began.refused.first;
        const which = `${what}, 2 in 240 ms with a block of 30 ms`;
        const [, most] = timeLeft(240 + limit.groupMs, began, began.refused);
        expectBetween(waitMs, 0, most, `${which}: \`waitMs\``);
        await clock.waitAsTold(waitMs);
        const next = await two.check(limit);
        const now = [next.admitted, next.first.left];
        expectSame(now, [true, 1], `${which}: waited ${waitMs} ms as told, and asked again`);
      });
    },
  }),

  defineStoreTest({
    name: "a reset ends a block in every process, and forgets those before it",
    test: async ({ processes: [one, two], clock }) => {
      const limits = everyCountOverTime(2, 300, { block: LONG_BLOCK });
      await clock.runAll(limits, async ({ what, limit }) => {
        await useUp(one, limit);
        // Then nothing is used any more, and only the block is left.
        await clock.waitFor(300 + limit.groupMs + CLOCK_MARGIN_MS);
        expectSame(await two.reset(limit), true, `${what}, blocked: whether there was anything`);
        expectSame(await one.left(limit), 2, `${what} of 2, blocked and reset: \`left\``);
        const { refused } = await useUp(two, limit);
        const { waitMs } = refused.first;
        expectBetween(
          waitMs,
          0,
          HOUR_MS + ROUNDED_UP_MS,
          `${what}, blocked again after a reset: \`waitMs\``,
        );
      });
    },
  }),

  defineStoreTest({
    name: "an attempt whose end nobody told begins no block by itself, but the next check that finds no room does",
    needs: [Need.SHARED_STORE, Need.MOVABLE_CLOCK],
    test: async ({ processes: [died, other], clock }) => {
      const limits = bothFailures(1, 10 * MINUTE_MS, { block: LONG_BLOCK });
      await clock.runAll(limits, async ({ what, limit }) => {
        const work = await died.check(limit, MINUTE_MS);
        await clock.waitSince(work, 5 * MINUTE_MS);
        const refused = await other.check(limit);
        const least = HOUR_MS - CLOCK_MARGIN_MS;
        const which = `${what}, 1 of 1 ended by itself 4 minutes ago, and the next check`;
        expectBetween(refused.first.waitMs, least, HOUR_MS + ROUNDED_UP_MS, `${which}: \`waitMs\``);
      });
    },
  }),

  defineStoreTest({
    name: "a request that comes at the moment of a reset begins no new block",
    test: async ({ processes: [one, two, three] }) => {
      const limits = everyCountOverTime(5, 10 * MINUTE_MS, { block: LONG_BLOCK });
      for (const { what, limit } of limits) {
        const rounds = Array.from({ length: 50 }, async (_, round) => {
          const own = { ...limit, key: `${limit.key}-${round}` };
          await useUp(one, own);
          await Promise.all([two.check(own), one.reset(own), three.check(own), two.check(own)]);
          const next = await three.check(own);
          expectSame(next.admitted, true, `${what}, round ${round + 1}, after a reset`);
        });
        await Promise.all(rounds);
      }
    },
  }),

  defineStoreTest({
    name: "when the clock of the store goes back, a block lasts as long as it did",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const block = { firstMs: 10 * MINUTE_MS, mostMs: HOUR_MS };
      await clock.runAll(everyCountOverTime(5, MINUTE_MS, { block }), async ({ what, limit }) => {
        const began = await useUp(one, limit);
        await clock.jump(-HOUR_MS);
        for (const who of [one, two]) {
          const refused = await who.check(limit);
          const [, most] = timeLeft(10 * MINUTE_MS, began, refused);
          // Nobody can know how long it had lasted before the jump.
          const slack = refused.answeredAt - began.sentAt;
          const which = `${what}, blocked for 10 minutes, and the clock back by an hour`;
          expectBetween(refused.first.waitMs, 9 * MINUTE_MS, most + slack, `${which}: \`waitMs\``);
        }
        await clock.waitAsTold((await one.inspect(limit)).waitMs);
        expectTrue((await two.check(limit)).admitted, `${what}: waited as told, and was refused`);
      });
    },
  }),

  defineStoreTest({
    name: "whoever sends as many as a limit allows, evenly, is never blocked",
    needs: [Need.MOVABLE_CLOCK],
    test: async ({ processes: [one, two], clock }) => {
      const block = LONG_BLOCK;
      const limits = [
        { what: "100 a minute at a pace", limit: rateAtPace(100, MINUTE_MS, { block }) },
        { what: "100 a minute, counted exactly", limit: exactRate(100, MINUTE_MS, { block }) },
        {
          what: "200 a minute in groups of half a second, and 1 % less",
          limit: exactRate(200, MINUTE_MS, { key: "in-groups", block, groupMs: 500 }),
          everyMs: 303,
        },
      ];
      await clock.runAll(limits, async ({ what, limit, everyMs = 600 }) => {
        for (let i = 1; i <= 250; i++) {
          const { admitted } = await (i % 2 === 0 ? one : two).check(limit);
          expectSame(admitted, true, `${what}, request ${i}: \`admitted\``);
          await clock.waitFor(everyMs);
        }
      });
    },
  }),
];
