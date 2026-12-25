import { LimitKind } from "../../limits/limit.js";
import { sleep } from "../../platform/timers.js";
import type { StoreLimit } from "../store.js";
import { expectSame, expectTrue } from "./expect.js";
import { everyKindWithPlaces, exactRate, openWork } from "./limits.js";
import { createRandom, type Random } from "./random.js";
import { atOnce, type Checked, type StoreProcess } from "./store-process.js";
import { defineStoreTest, Need, type StoreTestTools } from "./store-test.js";
import {
  CLOCK_MARGIN_MS,
  DAY_MS,
  expectInTime,
  HOUR_MS,
  type Span,
  type TestClock,
  waitInRealTime,
} from "./time.js";

/** For so long after its last look a line may be waited for: twice the longest time between two looks. */
const KEPT_AT_MOST_MS = 2000;

export const placeTests = [
  defineStoreTest({
    name: "never more is open than the limit, while work starts and ends in every process",
    test: async ({ processes }) => {
      const limit = openWork(5);
      const random = createRandom(1);
      let open = 0;
      let passed = 0;
      await atOnce(30, processes, async (process) => {
        for (let round = 0; round < 60; round++) {
          const units = 1 + random(2);
          const work = await process.check({ ...limit, units });
          if (work.admitted) {
            open += units;
            passed++;
            expectTrue(
              open <= 5,
              `${open} units are open where 5 may be, after ${passed} pieces of work`,
            );
          }
          await sleep(random(4));
          if (!work.admitted) continue;
          open -= units;
          await process.finish(work);
        }
      });
      expectSame(
        await processes[0].left(limit),
        5,
        `what is left when all ${passed} pieces of work have ended`,
      );
    },
  }),

  defineStoreTest({
    name: "a place holds all units of its request, and gives all of them back",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithPlaces(10, HOUR_MS)) {
        const large = await one.check({ ...limit, units: 7 });
        const small = await two.check({ ...limit, units: 2 });
        expectSame(await one.left(limit), 1, `${what}: what is left beside places of 7 and 2`);
        await one.finish(large);
        expectSame(await two.left(limit), 8, `${what}: what is left when the place of 7 has ended`);
        await two.finish(small);
        expectSame(await one.left(limit), 10, `${what}: what is left when both have ended`);
      }
    },
  }),

  defineStoreTest({
    name: "work that ends twice, or that never held anything, changes nothing",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithPlaces(5, HOUR_MS)) {
        const work = await one.check(limit);
        await one.check(limit);
        await one.finish(work, 0);
        for (const again of ["second", "third"]) {
          await one.finish(work, 1);
          expectSame(
            await two.left(limit),
            4,
            `${what}: what is left after the ${again} end of one of two`,
          );
        }
        await two.finish({ ...work, number: work.number + 1000 }, 1);
        expectSame(await one.left(limit), 4, `${what}: what is left after the end of unknown work`);
      }
    },
  }),

  defineStoreTest({
    name: "whoever has waited gets in, and no place is kept for good for a process that is gone",
    test: async ({ processes: [one, two], clock }) => {
      const waits = (waitedMs: number): StoreLimit => ({ ...openWork(1), waitedMs });
      const work = await two.check(waits(0));
      expectSame(work.admitted, true, "whether somebody new gets in while nobody waits");
      expectSame((await one.inspect(waits(3000))).room, false, "whether there is room beside it");
      await two.finish(work);
      expectSame(
        (await one.inspect(waits(3100))).room,
        true,
        "whether there is room when it ended",
      );
      const next = await one.check(waits(3200));
      expectSame(next.admitted, true, "whether the one who has waited gets in then");
      await one.finish(next);
      const last = await one.inspect(waits(3300));
      await clock.waitSince(last, KEPT_AT_MOST_MS);
      const late = await two.check(waits(0));
      expectSame(late.admitted, true, "whether others get in 2 s after the last look of a process");
    },
  }),

  defineStoreTest({
    name: "a place that nobody renews ends after its time, and not before",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two], clock }) => {
      const limit = openWork(3, { units: 3 });
      const work = await one.check(limit, 200);
      await expectEndAfter(clock, 200, work, two, limit, "a place of 200 ms");
      expectSame(await one.left(limit), 0, "what is left when its 3 units were taken again");
      for (const [i, beside] of [[], [exactRate(10, DAY_MS)]].entries()) {
        const roomy = openWork(2, { key: `put-back-${i}` });
        const late = { ...work, number: work.number + 1000 + i, asked: [roomy, ...beside] };
        const { sentAt } = await one.renewWork(late, 200, { putBack: true });
        const { answeredAt } = await one.repeatCheck(late, 200);
        const what = `a place of 200 ms, put back before its check at ${1 + beside.length} limits`;
        await expectEndAfter(clock, 200, { sentAt, answeredAt }, two, { ...roomy, units: 2 }, what);
      }
    },
  }),

  defineStoreTest({
    name: "a renewed place lives on, for as long as the renewal says",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two], clock }) => {
      const limit = openWork(3, { units: 3 });
      const work = await one.check(limit, 200);
      let last: Span = work;
      for (let round = 1; round <= 5; round++) {
        await clock.waitFor(60);
        const renewal = await one.renewWork(work, 200);
        expectInTime(200, last, renewal);
        const since = Math.round(renewal.sentAt - last.answeredAt);
        expectSame(renewal.isGone, false, `renewal ${round}, ${since} ms after the last: gone`);
        last = renewal;
      }
      await expectEndAfter(clock, 200, last, two, limit, "a place renewed for 200 ms");
    },
  }),

  defineStoreTest({
    name: "a place is remembered until its time is over, also when nobody asks for a while",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two] }) => {
      const limit = openWork(1);
      const work = await one.check(limit, 300);
      let last: Span = work;
      for (const which of ["a place", "a renewed place"]) {
        await waitInRealTime(200);
        const next = await two.check(limit);
        const renewal = await one.renewWork(work, 300);
        expectInTime(300, last, renewal);
        const answers = [next.admitted, renewal.isGone];
        const what = `after 200 of the 300 ms of ${which}: whether 1 more passes, and whether it is gone`;
        expectSame(answers, [false, false], what);
        last = renewal;
      }
    },
  }),

  defineStoreTest({
    name: "a long and a short place at one limit each end at their own time, whoever asks",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll([10, HOUR_MS], async (askerLastsMs) => {
        const limit = openWork(2, { key: `asked-with-${askerLastsMs}` });
        await one.check(limit, HOUR_MS);
        const short = await two.check(limit, 80);
        await clock.waitSince(short, 80 + CLOCK_MARGIN_MS);
        const next = await one.check(limit, askerLastsMs);
        const which = `asked with places of ${askerLastsMs} ms`;
        expectSame(
          [next.admitted, next.first.left],
          [true, 0],
          `${which}, when the short one is over`,
        );
      });
    },
  }),

  defineStoreTest({
    name: "a lost place is named by its position, and put back with its units when asked, also without room",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKindWithPlaces(10, HOUR_MS)) {
        const there = await one.check({ ...limit, units: 3 });
        const lost = { ...there, number: there.number + 1000 };
        const large = { ...limit, units: 6 };
        const places = (putBack: boolean) => [
          { work: there },
          { work: lost, limit: large, putBack },
          { work: there },
        ];
        expectSame(await one.renew(places(false)), [1], `${what}: which of three were gone`);
        expectSame(await two.left(limit), 7, `${what}: what is left when it wasn't to be put back`);
        expectSame(
          await one.renew(places(true)),
          [1],
          `${what}: which of three were gone, now put back`,
        );
        expectSame(await two.left(limit), 1, `${what}: what is left beside places of 3 and 6`);
        expectSame(
          await one.renew(places(true)),
          [],
          `${what}: which of three were gone, after that`,
        );
        const unused = { ...limit, key: `${limit.key}-unused` };
        expectSame(
          await one.renew([{ work: there, limit: unused }]),
          [0],
          `${what}: whether a place is gone where nothing is counted at all`,
        );
        const third = { ...there, number: there.number + 2000 };
        await one.renew([{ work: third, limit: large, putBack: true }]);
        expectSame(await two.left(limit), 0, `${what}: what is left with 15 open of 10`);
        await one.finish({ ...lost, charged: [{ position: 0, limit: large, mark: "" }] });
        expectSame(await two.left(limit), 1, `${what}: what is left when one of 6 has ended`);
      }
    },
  }),

  defineStoreTest({
    name: "a place is taken once and ends as one, in whichever order its check, renewals and ends arrive",
    test: async ({ processes }) => {
      const tried = everyKindWithPlaces(100, DAY_MS).flatMap(({ what, limit }) =>
        [1, 2].flatMap((units) => {
          const asked = { ...limit, key: `${what}, ${units} for each request`, units };
          const beside = { ...asked, key: `${asked.key}, beside a rate` };
          return [
            [asked],
            [beside, exactRate(100, DAY_MS, { key: `the rate beside ${beside.key}` })],
          ];
        }),
      );
      await Promise.all(
        // No process gives a number twice.
        tried.map((limits, i) => tryAnyOrder(processes, limits, 1000 + 10 * i, createRandom(i))),
      );
    },
  }),

  defineStoreTest({
    name: "100 places can be renewed in one call",
    test: async ({ processes: [one, two] }) => {
      const limits = Array.from({ length: 5 }, (_, i) => openWork(30, { key: `open-${i}` }));
      const works = await atOnce(100, [one], (process, i) =>
        process.check(limits[i % 5] ?? openWork(30)),
      );
      const unknown = [7, 50, 99];
      const places = works.map((work, i) =>
        unknown.includes(i) ? { work: { ...work, number: 1000 + i } } : { work },
      );
      expectSame(await one.renew(places), unknown, "which of 100 were gone");
      const left = await Promise.all(limits.map((limit) => two.left(limit)));
      expectSame(left, [10, 10, 10, 10, 10], "what is left at each of five limits of 30");
    },
  }),
];

/** Asks for the units of a place until they are free, which has to be when its time is over. */
async function expectEndAfter(
  clock: TestClock,
  lastsMs: number,
  since: Span,
  process: StoreProcess,
  limit: StoreLimit,
  what: string,
): Promise<void> {
  for (;;) {
    const next = await process.check(limit);
    if (next.admitted) {
      const age = next.answeredAt - since.sentAt;
      expectTrue(age >= lastsMs - CLOCK_MARGIN_MS, `${what} had ended after ${Math.round(age)} ms`);
      return;
    }
    const age = next.sentAt - since.answeredAt;
    expectTrue(
      age <= lastsMs + CLOCK_MARGIN_MS,
      `${what} was still there after ${Math.round(age)} ms`,
    );
    await clock.waitFor(2);
  }
}

/** Calls for three pieces of work, and what is left after each of them. Places are taken at the first limit. */
async function tryAnyOrder(
  [one, two]: StoreTestTools["processes"],
  limits: readonly StoreLimit[],
  number: number,
  random: Random,
): Promise<void> {
  const first = await one.check(limits);
  const limit = first.asked[0] as StoreLimit;
  await one.finish(first, 0);
  const works = [0, 1, 2].map((i) => ({ ...first, number: number + i }));
  const checked = new Set<Checked>();
  const open = new Set<Checked>();
  let failed = 0;
  const calls: string[] = [];
  const tell = async (call: string, { number }: Checked, answered?: Checked) => {
    calls.push(`${call} of ${number}`);
    const after = `after the ${calls.join(", the ")}`;
    const left = limit.size - failed - open.size * limit.units;
    if (answered) {
      const [answer] = answered.limits;
      const what = `${limit.key}: whether it gets in, whether it is charged, and what is left ${after}`;
      expectSame([answered.admitted, answer?.charged, answer?.left], [true, true, left], what);
    }
    expectSame(await two.left(limit), left, `${limit.key}: what is left ${after}`);
  };
  const check = async (work: Checked) => {
    checked.add(work);
    open.add(work);
    const answered = await one.repeatCheck(work);
    await tell("check", work, answered);
    return answered;
  };
  const putBack = async (work: Checked) => {
    open.add(work);
    await one.renew([{ work, putBack: true }]);
    await tell("renewal", work);
  };
  const end = async (work: Checked) => {
    const cost = random(2) * limit.units;
    if (limit.kind === LimitKind.FAILURES && open.has(work)) failed += cost;
    open.delete(work);
    await one.finish(work, cost);
    await tell("end", work);
  };
  const [early] = works as [Checked];
  await putBack(early);
  const [, beside] = (await check(early)).limits;
  if (beside) expectSame([beside.charged, beside.left], [true, 98], `${limit.key}: the rate`);
  for (let call = 0; call < 30; call++) {
    const work = works[random(works.length)] as Checked;
    const which = random(3);
    if (which === 0) await end(work);
    // One that comes again after the end was answered before it, so nobody sends it any more.
    else if (which === 1 && (open.has(work) || !checked.has(work))) await check(work);
    else await putBack(work);
  }
  for (const work of works) await end(work);
}
