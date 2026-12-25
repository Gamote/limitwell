import type { StoreLimit } from "../store.js";
import { expectBetween, expectTrue } from "./expect.js";
import {
  type ExpectedCount,
  ExpectedCountAtPace,
  ExpectedExactCount,
} from "./expected-corrections.js";
import { exactRate, rateAtPace } from "./limits.js";
import { createRandom, type Random } from "./random.js";
import type { Checked, StoreProcess } from "./store-process.js";
import { defineStoreTest } from "./store-test.js";
import type { TestClock } from "./time.js";

interface RandomRun {
  readonly what: string;
  readonly limit: StoreLimit;
  /** Then costs also turn out higher than what was asked for. */
  readonly higher: boolean;
}

/** Longer waits would make a test slow, and are looked at elsewhere. */
const LONGEST_WAIT_MS = 300;

const RUNS: readonly RandomRun[] = [
  { what: "20 in 400 ms, counted exactly", limit: exactRate(20, 400), higher: false },
  {
    what: "20 in 400 ms, counted exactly, with higher costs",
    limit: exactRate(20, 400),
    higher: true,
  },
  {
    what: "300 in 600 ms, in groups of 5 ms",
    limit: exactRate(300, 600, { groupMs: 5 }),
    higher: false,
  },
  {
    what: "300 in 600 ms, in groups of 5 ms, with higher costs",
    limit: exactRate(300, 600, { groupMs: 5 }),
    higher: true,
  },
  {
    what: "50 in 500 ms at a pace, burst 20",
    limit: rateAtPace(50, 500, { burst: 20 }),
    higher: true,
  },
  { what: "100 in 300 ms at a pace", limit: rateAtPace(100, 300), higher: true },
];

export const randomCostTests = [
  defineStoreTest({
    name: "random requests and corrections: who gets in had room, who is refused had none, and who waits gets in",
    test: async ({ processes: [one, two], clock }) => {
      const runs = [1, 2, 3].flatMap((seed) => {
        return RUNS.map((run, i) => ({ ...run, seed, key: `run-${i}-${seed}` }));
      });
      await clock.runAll(runs, ({ seed, key, ...run }) => {
        const limit = { ...run.limit, key };
        const count: ExpectedCount<unknown> =
          limit.countsForMs > 0 ? new ExpectedExactCount(limit) : new ExpectedCountAtPace(limit);
        return askAtRandom(clock, [one, two], { ...run, limit }, count, seed);
      });
    },
  }),
];

async function askAtRandom<Work>(
  clock: TestClock,
  processes: readonly [StoreProcess, StoreProcess],
  { what, limit, higher }: RandomRun,
  count: ExpectedCount<Work>,
  seed: number,
): Promise<void> {
  const random = createRandom(seed);
  const works: { process: StoreProcess; checked: Checked; cost: number; expected: Work }[] = [];
  const until = clock.now() + 1200;
  // What went beyond a limit that counts exactly is paid back, so there somebody can be refused who has room.
  const paysBack = higher && limit.countsForMs > 0;

  const ask = async (process: StoreProcess, asked: StoreLimit, which: string): Promise<Checked> => {
    const checked = await process.check(asked);
    const { least, most } = count.use(checked);
    const used = `${least.toFixed(2)} to ${most.toFixed(2)} of ${limit.size} were used`;
    if (!checked.admitted) {
      const message = `${which}: ${asked.units} were refused when ${used}`;
      expectTrue(paysBack || most + asked.units > limit.size, message);
      return checked;
    }
    expectTrue(
      least + asked.units <= limit.size,
      `${which}: ${asked.units} were let in when ${used}`,
    );
    const mostLeft = limit.size - least - asked.units;
    const leastLeft = paysBack ? 0 : Math.floor(limit.size - most - asked.units);
    expectBetween(checked.first.left, Math.max(0, leastLeft), mostLeft, `${which}: what is left`);
    const expected = count.charge(asked.units, checked);
    works.push({ process, checked, cost: asked.units, expected });
    return checked;
  };

  for (let step = 1; clock.now() < until; step++) {
    await clock.waitFor(random(12));
    const which = `${what}, seed ${seed}, step ${step}`;
    const work = works[Math.max(0, works.length - 1 - random(8))];
    if (work !== undefined && random(3) === 0) {
      const cost = drawCost(random, work.cost, limit.size, higher);
      const change = cost - work.cost;
      count.correct(work.expected, change, await work.process.finish(work.checked, cost));
      work.cost = cost;
      continue;
    }
    const process = processes[random(2)] ?? processes[0];
    const asked = { ...limit, units: 1 + random(Math.ceil(limit.size / 3)) };
    const { admitted, first } = await ask(process, asked, which);
    if (admitted || random(3) > 0 || Number(first.waitMs) > LONGEST_WAIT_MS) continue;
    await clock.waitAsTold(first.waitMs);
    const again = await ask(process, asked, `${which}, after waiting`);
    expectTrue(
      again.admitted,
      `${which}: ${asked.units} waited ${first.waitMs} ms as told, and were refused`,
    );
  }
}

function drawCost(random: Random, cost: number, size: number, higher: boolean): number {
  return higher ? random(Math.ceil(size / 2)) : random(cost + 1);
}
