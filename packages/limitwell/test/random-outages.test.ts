import { expect, it } from "vitest";
import { concurrency, defineLimits, failures, type HeldOpen, rate } from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { moveTimeByHand, pass } from "./moved-time.ts";
import { type Random, randomFrom } from "./random-from.ts";

moveTimeByHand();

const PLACES = 20;
const TOKENS = 1_000_000;
const ATTEMPTS = 100_000;

interface Work {
  /** Counted by the store itself, or perhaps only by the process while the store was away. */
  readonly isInStore: boolean;
  readonly held: HeldOpen<string, "tokens", true>;
  readonly estimate: number;
  cost: number;
  hasFailed: boolean;
}

/** Each check and each renewal takes its own time, so it can arrive after calls that were sent later. */
function overManyConnections(random: Random): Readonly<Record<string, number>> {
  return {
    get check() {
      return random.int(1, 1500);
    },
    get renew() {
      return random.int(1, 1500);
    },
  };
}

/** Work that starts, ends and costs another amount, while the network to the store breaks and comes back. */
async function runOutages(seed: number, losesAnswers: boolean) {
  const random = randomFrom(seed);
  const networks = Object.values(Network).filter(
    (network) => losesAnswers || network !== Network.LOSES_ANSWERS,
  );
  const store = new BreakableStore();
  const limits = defineLimits(
    {
      tokens: rate(TOKENS, { hours: 5 }, { counts: "tokens" }),
      open: concurrency(PLACES),
      signIns: failures(ATTEMPTS, { hours: 5 }),
    },
    {
      store,
      log: () => undefined,
    },
  );
  const who = { tokens: "ada", open: "ada", signIns: "ada" };
  const open = new Set<Work>();
  const all: Work[] = [];
  const correct = (work: Work) => {
    work.cost = random.int(0, 200);
    work.held.setCost({ tokens: work.cost });
  };
  const start = async () => {
    const cost = random.int(1, 100);
    const held = await limits.hold(who, { cost: { tokens: cost } });
    if (!held.ok) return;
    // Nobody knows what is left while the store is away.
    const isInStore = held.limits.tokens !== undefined;
    const work = { isInStore, held, estimate: cost, cost, hasFailed: false } as Work;
    all.push(work);
    open.add(work);
  };
  const end = (work: Work) => {
    open.delete(work);
    work.hasFailed = random.chance(0.4);
    void work.held.end({ failed: work.hasFailed });
  };

  for (let step = 0; step < 300; step++) {
    if (random.chance(0.05)) store.network = random.pick(...networks);
    else if (random.chance(0.1)) store.network = Network.UP;
    if (random.chance(0.1)) store.arrivesAfterMs = random.pick({}, overManyConnections(random));
    if (random.chance(0.5)) void start();
    for (const work of [...open]) if (random.chance(0.05)) end(work);
    const some = all[random.int(0, all.length)];
    if (some !== undefined && random.chance(0.3)) correct(some);
    await pass(random.pick(0, 1, random.int(1, 100), random.int(100, 3000)));
  }
  store.network = Network.UP;
  store.arrivesAfterMs = {};
  await pass(2000);
  for (const work of [...open]) end(work);
  for (let second = 0; second < 12; second++) {
    void limits.inspect(who).catch(() => undefined);
    await pass(1000);
  }

  const state = await limits.inspect(who);
  const sum = (works: readonly Work[], amount: (work: Work) => number) =>
    works.reduce((total, work) => total + amount(work), 0);
  const sure = all.filter(({ isInStore }) => isInStore);
  return {
    works: all.length,
    placesLeftBehind: PLACES - (state.open?.left ?? 0),
    tokens: TOKENS - (state.tokens?.left ?? 0),
    tokensAtLeast: sum(sure, ({ cost }) => cost),
    tokensAtMost: sum(all, ({ estimate, cost }) => Math.max(estimate, cost)),
    failed: ATTEMPTS - (state.signIns?.left ?? 0),
    failedAtLeast: sum(sure, ({ hasFailed }) => Number(hasFailed)),
    failedAtMost: sum(all, ({ hasFailed }) => Number(hasFailed)),
  };
}

it.each(Array.from({ length: 10 }, (_, i) => i))(
  "after any outages no place is left behind, and what the store was told is counted: seeds from %i00",
  async (hundred) => {
    for (
      let seed = hundred * 100;
      seed < hundred * 100 + Number(process.env["OUTAGES"] ?? 3);
      seed++
    ) {
      const end = await runOutages(seed, seed % 2 === 0);
      const at = `seed ${seed}, ${JSON.stringify(end)}`;
      expect(end.works, at).toBeGreaterThan(10);
      expect(end.placesLeftBehind, at).toBe(0);
      expect(end.failed, at).toBeGreaterThanOrEqual(end.failedAtLeast);
      expect(end.failed, at).toBeLessThanOrEqual(end.failedAtMost);
      expect(end.tokens, at).toBeGreaterThanOrEqual(end.tokensAtLeast);
      expect(end.tokens, at).toBeLessThanOrEqual(end.tokensAtMost);
    }
  },
);
