import { Redis } from "ioredis";
import { LimitKind, memory } from "limitwell";
import type { Store, StoreLimit } from "limitwell/store";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exactRate,
  failuresAtPace,
  longQuota,
  openWork,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { createRandom, type Random } from "../../limitwell/src/stores/suite/random.ts";
import type { Checked, StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { hasPlaces } from "../src/scripts/limits.ts";
import { moveKeys } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import {
  changeStore,
  countDecisions,
  type Decided,
  type Lateness,
  openBoth,
  openLargeOnly,
  readStored,
  type Send,
  type StandingClock,
  withoutMarks,
} from "./short-script.ts";

const SEEDS = 40;
const STEPS = 80;
const MINUTE_MS = 60_000;

/** Small ones, so that many requests are refused. The large ones are used up by what a request costs. */
const limits = [
  rateAtPace(5, 1000, { key: "pace" }),
  rateAtPace(7, MINUTE_MS, { key: "odd-pace", burst: 3 }),
  rateAtPace(1000, 24 * HOUR_MS, { key: "long-pace", burst: 4 }),
  exactRate(4, 1000, { key: "exact" }),
  exactRate(100, 6000, { key: "most-exact" }),
  exactRate(20, 6000, { key: "groups", groupMs: 50 }),
  exactRate(200, 6000, { key: "large", groupMs: 50 }),
  exactRate(700, MINUTE_MS, { key: "larger", groupMs: 500 }),
  openWork(1, { key: "one" }),
  openWork(3, { key: "few" }),
];
/** Requests that count 1 would never use it up. */
const LARGEST = exactRate(5_000_000_000, MINUTE_MS, { key: "largest", groupMs: 500 });
/** Only the large script decides these, for the same request as the others. */
const others: readonly StoreLimit[] = [
  longQuota(30),
  exactRate(2, 1000, { key: "blocks", block: { firstMs: 500, mostMs: 4000 } }),
];
const inspected = [...limits, LARGEST, ...others].map((limit) => ({ ...limit, units: 1 }));
/** What makes one of the limits above something for the large script, on the same count. */
const twists: readonly ((size: number, random: Random) => Partial<StoreLimit>)[] = [
  () => ({ units: 2 }),
  (size, random) => ({ units: 1 + random(size) }),
  () => ({ units: 0 }),
  () => ({ enforced: false }),
  () => ({ tellFrees: true }),
];
/** From this size on requests come with a cost more often, or there would always be room. */
const LARGE = 100;

function pick<Item>(random: Random, items: readonly Item[]): Item {
  return items[random(items.length)] as Item;
}

/** Up to four limits in any order. Now and then with other numbers, as from a server that has a newer version. */
function drawLimits(random: Random, often = [...limits, LARGEST]): readonly StoreLimit[] {
  const drawn = new Map<string, StoreLimit>();
  for (let i = random(4); i >= 0; i--) {
    const limit = pick(random, random(12) === 0 ? others : often);
    const isChanged = random(12) === 0 && !others.includes(limit);
    const size = Math.max(1, limit.size + pick(random, [-2, 1]));
    const changed = isChanged
      ? { size, microsecondsPerUnit: limit.microsecondsPerUnit * 0.75 }
      : {};
    const isTwisted = random(limit.size >= LARGE ? 5 : 15) === 0 && !others.includes(limit);
    const twist = isTwisted ? pick(random, twists)(limit.size, random) : {};
    drawn.set(limit.key, { ...limit, ...changed, ...twist });
  }
  return [...drawn.values()];
}

/** The same, where every limit counts 1 and keeps callers out. */
function drawSimpleLimits(random: Random): readonly StoreLimit[] {
  return drawLimits(random, limits).map((limit) => ({ ...limit, units: 1, enforced: true }));
}

function drawMove(random: Random): number {
  const kind = random(100);
  if (kind < 45) return random(3000) / 1000;
  if (kind < 85) return random(400_000) / 1000;
  if (kind < 97) return random(4_000_000) / 1000;
  return random(200_000);
}

/** Two processes that are asked the same, and have to answer the same. */
interface Pair {
  readonly ours: StoreProcess;
  readonly large: StoreProcess;
  readonly late: Lateness;
  /** How many corrections of a cost that had been corrected before have changed what is left. */
  correctedAgain: number;
}
/** The same piece of work with both, and when it was asked. */
interface Work {
  readonly ours: Checked;
  readonly large: Checked;
  readonly at: number;
  isFinished: boolean;
}
type Works = Work[];
type Answers = readonly [ours: unknown, large: unknown];

const holdsPlace = ({ asked }: Checked) => asked.some(({ kind }) => hasPlaces(kind));
/** A call is remembered for at least so long. */
const REMEMBERED_MS = 120_000;

/** One random call to both. Gives nothing when there is nothing to do it with. */
async function step(pair: Pair, works: Works, random: Random, now: number): Promise<Answers> {
  const { ours, large, late } = pair;
  const both = <Result>(ask: (process: StoreProcess) => Promise<Result>) =>
    Promise.all([ask(ours), ask(large)]);
  const what = random(100);
  const work = works[random(works.length)];
  if (what < 30 && work !== undefined) {
    const costs = work.ours.asked.map(({ units, size }) =>
      pick(random, [units, units, 0, random(4), 14, random(size)]),
    );
    if (holdsPlace(work.ours)) works.splice(works.indexOf(work), 1);
    const readLeft = async () =>
      (await ours.inspectAll(work.ours.asked)).map(({ left }) => left).join();
    const before = work.isFinished ? await readLeft() : undefined;
    await Promise.all([ours.finish(work.ours, ...costs), large.finish(work.large, ...costs)]);
    if (work.isFinished && (await readLeft()) !== before) pair.correctedAgain++;
    work.isFinished = true;
    return [undefined, undefined];
  }
  if (what < 38) {
    const lastsMs = pick(random, [300, 5000, 30_000]);
    const putBack = random(2) === 0;
    const places = works.flatMap(({ ours, large }) =>
      ours.asked
        .filter(({ kind }) => hasPlaces(kind))
        .map((limit) => ({
          ours: { work: ours, limit, putBack },
          large: { work: large, limit, putBack },
        })),
    );
    return Promise.all([
      ours.renew(
        places.map((place) => place.ours),
        lastsMs,
      ),
      large.renew(
        places.map((place) => place.large),
        lastsMs,
      ),
    ]);
  }
  if (what < 50 && work !== undefined) {
    const isKept = work.ours.asked.length > 1 || !holdsPlace(work.ours);
    if (work.isFinished || !isKept || now - work.at > REMEMBERED_MS) return [undefined, undefined];
    // It arrives again much later, maybe when nobody waits any more, and its end goes by what is answered then.
    late.isOn = random(2) === 0;
    const again = await Promise.all([ours.repeatCheck(work.ours), large.repeatCheck(work.large)]);
    late.isOn = false;
    const repeated = { ours: again[0], large: again[1], at: work.at, isFinished: false };
    works[works.indexOf(work)] = repeated;
    return [withoutMarks(again[0]), withoutMarks(again[1])];
  }
  const asked = drawLimits(random);
  const rates = asked.filter(({ kind }) => kind === LimitKind.RATE);
  if (what < 53 && rates[0] !== undefined) {
    const [limit] = rates;
    const ms = random(3000);
    await both((process) => process.pause(limit, ms));
    return [undefined, undefined];
  }
  if (what < 55) return both((process) => process.reset(...rates));
  const lastsMs = pick(random, [200, 5000, 30_000]);
  const [first, expected] = await both((process) => process.check(asked, lastsMs));
  if (first.admitted) works.push({ ours: first, large: expected, at: now, isFinished: false });
  if (works.length > 10) works.shift();
  if (random(6) > 0) return [withoutMarks(first), withoutMarks(expected)];
  // Its answer was lost, so the client sends it again. Meanwhile others may have asked as well.
  if (random(2) === 0) await both((process) => process.check(asked.slice(0, 1), lastsMs));
  const again = await Promise.all([
    ours.repeatCheck(first, lastsMs),
    large.repeatCheck(expected, lastsMs),
  ]);
  return [[first, again[0]].map(withoutMarks), [expected, again[1]].map(withoutMarks)];
}

/** In how many milliseconds one more has room, by what an answer says of each limit. Nobody knows when work ends. */
function untilRoom({ asked, limits }: Checked): readonly number[] {
  return limits.flatMap(({ charged, waitMs, fullAgainMs }, i) => {
    const { countsForMs, size, microsecondsPerUnit } = asked[i] as StoreLimit;
    if (!charged) return typeof waitMs === "number" ? waitMs : [];
    // Whoever is next at a pace isn't told, and works it out from the answer of the one before.
    return countsForMs > 0
      ? []
      : Math.ceil(fullAgainMs - ((size - 1) * microsecondsPerUnit) / 1000);
  });
}

describe.each(programs)("the short script and the large one in $name", (program) => {
  let server: RedisServer;
  let client: Redis;
  beforeAll(async () => {
    server = await startServer(program);
    client = new Redis(server.socket);
  });
  afterAll(async () => {
    client.disconnect();
    await server.close();
  });

  /** Every second call goes to a store that has only the large scripts, as if two versions ran side by side. */
  const takeTurns = (send: Send, app: string): Store => {
    const stores = [redis(send, { app }), openLargeOnly(send, app)] as const;
    // A check that arrives again comes from the same process, so from the same version.
    const storeFor = ({ number }: { readonly number: number }) => stores[number % 2] as Store;
    return changeStore(stores[0], {
      check: (check, call) => storeFor(check).check(check, call),
      finish: (finish, call) => storeFor(finish).finish(finish, call),
    });
  };

  let decided: Decided;
  beforeEach(() => {
    decided = { short: 0, large: 0 };
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** With few of them, a comparison says little about the short one. */
  const shareOfShort = () => decided.short / (decided.short + decided.large);

  const ways = [
    { title: "", open: (send: Send, app: string) => redis(send, { app }), least: 0.4 },
    { title: ", also when they take turns on the same counts", open: takeTurns, least: 0.2 },
  ];

  it.each(ways)("give the same answers to the last digit$title", async ({ open, least }) => {
    let correctedAgain = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = createRandom(seed);
      const clock: StandingClock = { now: 1_800_000_000_000 + random(1_000_000) / 1000 };
      const { app, largeApp, send, late, large, openOurs } = openBoth(client, clock);
      const ours = openOurs(open(countDecisions(send, decided), app));
      const pair: Pair = { ours, large, late, correctedAgain: 0 };
      const works: Works = [];
      for (let i = 0; i < STEPS; i++) {
        const ms = drawMove(random);
        clock.now = Math.round((clock.now + ms) * 1000) / 1000;
        if (ms > 1000)
          for (const name of [app, largeApp]) await moveKeys(client, name, Math.floor(ms));
        const [answer, expected] = await step(pair, works, random, clock.now);
        expect(answer, `seed ${seed}, step ${i}`).toEqual(expected);
        const [state, stateOfLarge] = await Promise.all([
          pair.ours.inspectAll(inspected),
          large.inspectAll(inspected),
        ]);
        expect(state, `seed ${seed}, after step ${i}`).toEqual(stateOfLarge);
        const [stored, storedByLarge] = await Promise.all(
          [app, largeApp].map((name) => readStored(client, name, clock.now, inspected)),
        );
        expect(stored, `seed ${seed}, stored after step ${i}`).toEqual(storedByLarge);
      }
      correctedAgain += pair.correctedAgain;
    }
    expect(correctedAgain).toBeGreaterThan(SEEDS);
    expect(shareOfShort()).toBeGreaterThan(least);
  });

  it.each(ways)(
    "let in the same ones of those who wait, at the same moment$title",
    async ({ open, least }) => {
      let letIn = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const random = createRandom(seed);
        const clock: StandingClock = { now: 1_800_000_000_000 + random(1_000_000) / 1000 };
        const { app, largeApp, send, large, openOurs } = openBoth(client, clock);
        const ours = openOurs(open(countDecisions(send, decided), app));
        const works: Works = [];
        let waiting: readonly (readonly StoreLimit[])[] = [];
        for (let i = 0; i < STEPS / 2; i++) {
          const refused: (readonly StoreLimit[])[] = [];
          const waits: number[] = [];
          const newOnes = Array.from({ length: 1 + random(3) }, () => drawSimpleLimits(random));
          for (const asked of [...waiting, ...newOnes]) {
            const [answer, expected] = await Promise.all([ours.check(asked), large.check(asked)]);
            const what = `seed ${seed}, step ${i}, ${asked.map(({ key }) => key)}`;
            expect(withoutMarks(answer), what).toEqual(withoutMarks(expected));
            waits.push(...untilRoom(answer).filter((ms) => ms > 0));
            if (!answer.admitted) refused.push(asked);
            else if (holdsPlace(answer))
              works.push({ ours: answer, large: expected, at: clock.now, isFinished: false });
            if (answer.admitted && waiting.includes(asked)) letIn++;
          }
          // Whoever has waited longest gives up when there are many.
          waiting = refused.slice(-6);
          const work = random(2) === 0 ? works.shift() : undefined;
          if (work !== undefined)
            await Promise.all([ours.finish(work.ours), large.finish(work.large)]);
          // They ask again when the soonest is told to, or a moment before, as a timer can be early.
          const ms = Math.max(0, Math.min(HOUR_MS, ...waits) - random(3));
          clock.now = Math.round((clock.now + ms) * 1000) / 1000;
          if (ms > 1000)
            for (const name of [app, largeApp]) await moveKeys(client, name, Math.floor(ms));
        }
      }
      expect(letIn).toBeGreaterThan(SEEDS * 5);
      expect(shareOfShort()).toBeGreaterThan(least);
    },
  );

  /** Of such a unit a thousand millionth drains in 500 ms, and less than that is none. The short script knows no longer one. */
  const UNIT_MS = 5e11;
  const block = { firstMs: HOUR_MS, mostMs: HOUR_MS };

  it.each([
    { drained: "nearly", missingMs: 550, left: 0 },
    { drained: "as good as", missingMs: 450, left: 1 },
  ])("round as memory() does when a unit has $drained drained", async ({ missingMs, left }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock: StandingClock = { now: 1_800_000_000_000 };
    const { large, openOurs, openProcess } = openBoth(client, clock);
    const calls = rateAtPace(2, 2 * UNIT_MS);
    const full = rateAtPace(1, 2 * UNIT_MS, { key: "full" });
    const signIns = failuresAtPace(2, 2 * UNIT_MS, { block });
    for (const store of [openOurs(), large, openProcess(memory())]) {
      clock.now = 1_800_000_000_000;
      vi.setSystemTime(clock.now);
      await store.take(calls);
      await store.take(signIns);
      await store.take(full);
      clock.now += UNIT_MS - missingMs;
      vi.setSystemTime(clock.now);
      expect((await store.take(calls)).first.left).toBe(left);
      expect((await store.inspect(calls)).left).toBe(left);
      expect((await store.check([calls, full])).limits[0]?.room).toBe(left === 1);
      expect((await store.check(calls)).admitted).toBe(left === 1);
      await store.take(signIns);
      expect((await store.inspect(signIns)).left).toBe(left);
      expect((await store.check(signIns)).admitted).toBe(left === 1);
    }
  });

  it("never let in more when the clock goes back", async () => {
    let compared = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = createRandom(seed);
      const clock: StandingClock = { now: 1_800_000_000_000 };
      const { app, send, large, openOurs } = openBoth(client, clock);
      const ours = openOurs(redis(countDecisions(send, decided), { app }));
      for (let i = 0; i < STEPS; i++) {
        const ms = random(15) === 0 ? -random(3000) : drawMove(random);
        clock.now = Math.round((clock.now + ms) * 1000) / 1000;
        const asked = drawSimpleLimits(random);
        const [answer, expected] = await Promise.all([ours.check(asked), large.check(asked)]);
        const what = `seed ${seed}, step ${i}`;
        // What was over and still there counts once more, so it may refuse. From then on they count apart.
        expect(answer.admitted && !expected.admitted, what).toBe(false);
        if (answer.admitted !== expected.admitted) break;
        for (const [at, { left }] of expected.limits.entries())
          expect(answer.limits[at]?.left, what).toBeLessThanOrEqual(left);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan((SEEDS * STEPS) / 2);
    expect(shareOfShort()).toBeGreaterThan(0.4);
  });
});
