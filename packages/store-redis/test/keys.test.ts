import { Redis } from "ioredis";
import { concurrency, defineLimits, Every, failures, LimitKind, quota, rate } from "limitwell";
import type { StoreLimit } from "limitwell/store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  everyCountOverTime,
  everyKind,
  everyKindWithoutPlaces,
  exactFailures,
  exactRate,
  failuresAtPace,
  longQuota,
  openWork,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { type Checked, StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { DAY_MS, HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { randomFrom } from "../../limitwell/test/random-from.ts";
import { redis } from "../src/index.ts";
import { newApp, sendWithClock } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import { openBoth, type StandingClock } from "./short-script.ts";

/** How much longer than its count a key lives, since Redis works out its end from an older reading of the clock. */
const LONGER_MS = 1000;
/** A life is rounded up, and then set and read by a clock of whole milliseconds. */
const ROUNDED_MS = 3;
const REMEMBERED_MS = 120_000;
const PLACE_MS = 30_000;
/** A quota's count outlives its period by so much, for a clock that is set back. */
const PERIOD_LONGER_MS = HOUR_MS;
/** A busy computer may need so long from a call until its key is looked at. */
const SLOW_MS = 20_000;
const BLOCK = { firstMs: 90_000, mostMs: 600_000 };

/** Of a process, before the number of its check, and of a server. */
const RANDOM_NAMES = /\b[\da-f]{12}(?=\.)|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g;

type Steps = (process: StoreProcess, limit: StoreLimit) => Promise<void>;
/** What the keys of a limit hold, by their names. */
type Stored = Readonly<Record<string, string>>;

const kinds = [
  ...everyKind(10, HOUR_MS, { key: "count" }),
  ...everyCountOverTime(2, HOUR_MS, { key: "count", block: BLOCK }).map(({ what, limit }) => {
    return { what: `${what}, with a block`, limit };
  }),
];

describe.each(programs)("the keys in $name", (program) => {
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

  const clock: StandingClock = { now: 0 };
  const openProcess = (app: string) =>
    new StoreProcess(redis(client, { app }), "test", new TestClock());

  /** How long each key of the app still lives, by what stands behind the name of the app. */
  const readLives = async (app: string): Promise<ReadonlyMap<string, number>> => {
    const keys = await client.keys(`*${app}*`);
    const lives = await Promise.all(keys.map((key) => client.pttl(key)));
    return new Map(keys.map((key, i) => [key.replace(`{${app}}:`, ""), lives[i] ?? 0]));
  };

  /** What a key holds: bytes as hexadecimal digits, and a random name as "id". */
  const readText = async (key: string): Promise<string> => {
    if ((await client.type(key)) === "zset")
      return (await client.zrange(key, 0, -1, "WITHSCORES")).join(" ").replace(RANDOM_NAMES, "id");
    const bytes = (await client.getBuffer(key)) ?? Buffer.of();
    const text = bytes.toString("latin1");
    return /^[ -~]*$/.test(text) ? text : bytes.toString("hex");
  };

  it.each(kinds)("live as long as their count, and a second longer: $what", async ({ limit }) => {
    const app = newApp();
    const process = openProcess(app);
    const random = randomFrom(7);
    const works: Checked[] = [];
    const periodMs = limit.countsForMs + limit.groupMs;
    const longerMs = LONGER_MS + (limit.kind === LimitKind.QUOTA ? PERIOD_LONGER_MS : 0);
    const drainMs = (limit.size * limit.microsecondsPerUnit) / 1000;
    const act = async (own: StoreLimit): Promise<unknown> => {
      const work = works[random.int(0, works.length)];
      const what = random.int(1, 20);
      if (what === 1) return process.reset(own);
      if (what === 2 && limit.kind === LimitKind.RATE && limit.block === undefined)
        return process.pause(own, 90_000);
      if (what > 10 && work !== undefined)
        return process.finish(work, random.int(0, limit.block === undefined ? 4 : 1));
      return works.push(await process.check(own, PLACE_MS));
    };
    for (let step = 0; step < 60; step++) {
      await act({ ...limit, units: limit.block === undefined ? random.int(1, 3) : 1 });
      const before = performance.now();
      const lives = await readLives(app);
      const { fullAgainMs } = await process.inspect({ ...limit, units: 0 });
      const untilFullMs = fullAgainMs + performance.now() - before + ROUNDED_MS;
      const placesMs = PLACE_MS + Math.max(periodMs, drainMs);
      // What drains beside open attempts is needed until none of them can become a failure any more.
      const isBesidePlaces = limit.kind === LimitKind.FAILURES && limit.countsForMs === 0;
      const most: Readonly<Record<string, number>> = {
        count: isBesidePlaces ? Math.max(untilFullMs, placesMs) : untilFullMs,
        places: placesMs,
        period: untilFullMs + PERIOD_LONGER_MS,
        block: untilFullMs + BLOCK.mostMs,
      };
      for (const [key, ms] of lives) {
        const longest = (most[key.split(":").at(-1) ?? ""] ?? REMEMBERED_MS) + LONGER_MS;
        expect(ms, `${key} after step ${step}`).toBeLessThanOrEqual(longest);
        // -1 would be a key without an end.
        expect(ms, `${key} after step ${step}`).toBeGreaterThan(0);
      }
      if (fullAgainMs === 0) continue;
      const counts = [...lives].filter(([key]) => /:(count|places|period|block)$/.test(key));
      const longest = Math.max(...counts.map(([, ms]) => ms));
      expect(longest, `step ${step}`).toBeGreaterThan(fullAgainMs + longerMs - ROUNDED_MS);
    }
  });

  it.each(everyKindWithoutPlaces(10, HOUR_MS))(
    "are gone when everything was given back: $what",
    async ({ limit }) => {
      const app = newApp();
      const process = openProcess(app);
      await process.finish(await process.check({ ...limit, units: 3 }), 0);
      const keys = [...(await readLives(app)).keys()];
      expect(keys.filter((key) => key.includes(limit.key))).toEqual([]);
    },
  );

  it("of a block outlives it by the longest block, since the next one would be longer until then", async () => {
    const app = newApp();
    const process = openProcess(app);
    const limit = exactRate(1, HOUR_MS, { block: BLOCK });
    await process.check(limit);
    const { fullAgainMs } = (await process.check(limit)).first;
    const ms = (await readLives(app)).get(`1:test:${limit.key}:block`);
    expect(ms).toBeGreaterThan(fullAgainMs + BLOCK.mostMs - SLOW_MS);
  });

  it("of a long place outlives a short one that comes later", async () => {
    const app = newApp();
    const process = openProcess(app);
    for (const limit of [openWork(5), failuresAtPace(5, 1000)]) {
      await process.check(limit, HOUR_MS);
      const short = await process.check(limit, 1000);
      await process.renew([{ work: short }], 2000);
      const ms = (await readLives(app)).get(`1:test:${limit.key}:places`);
      expect(ms).toBeGreaterThan(HOUR_MS - SLOW_MS);
    }
  });

  it.each([failuresAtPace(5, HOUR_MS), exactFailures(5, HOUR_MS)])(
    "of an open attempt lives until it matters no more, also after a renewal: $key",
    async (limit) => {
      const app = newApp();
      const process = openProcess(app);
      const work = await process.check(limit, PLACE_MS);
      const key = `1:test:${limit.key}:places`;
      expect((await readLives(app)).get(key)).toBeGreaterThan(HOUR_MS - SLOW_MS);
      await process.renew([{ work }], 2 * PLACE_MS);
      expect((await readLives(app)).get(key)).toBeGreaterThan(HOUR_MS + PLACE_MS - SLOW_MS);
    },
  );

  it("of what a call was answered lives for two minutes from the last one", async () => {
    const app = newApp();
    const process = openProcess(app);
    await process.check(exactRate(5, HOUR_MS));
    const [ms] = [...(await readLives(app))].flatMap(([key, ms]) =>
      key.includes(":checks:") ? [ms] : [],
    );
    expect(ms).toBeGreaterThan(REMEMBERED_MS - SLOW_MS);
  });

  it("of the calls of one process are few", async () => {
    const app = newApp();
    const process = openProcess(app);
    for (let i = 0; i < 100; i++) await process.check(exactRate(1000, HOUR_MS));
    const calls = [...(await readLives(app)).keys()].filter((key) => key.includes(":checks:"));
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  it("of more failures than allowed isn't shortened by an attempt that lives on", async () => {
    const app = newApp();
    const process = openProcess(app);
    const limit = failuresAtPace(5, HOUR_MS, { enforced: false });
    // It takes four hours until none of them counts any more.
    const work = await process.check(limit);
    await process.finish(await process.check(limit), 20);
    await process.renew([{ work }], PLACE_MS);
    const ms = (await readLives(app)).get(`1:test:${limit.key}`);
    expect(ms).toBeGreaterThan(4 * HOUR_MS - SLOW_MS);
  });

  it("that tells whether everything was lost lives for longer than any limit, from each start of a process", async () => {
    const app = newApp();
    const lifeOfText = async () => (await readLives(app)).get("1:data");
    await openProcess(app).store.findNotices?.();
    expect(await lifeOfText()).toBeGreaterThan(366 * DAY_MS - SLOW_MS);
    await client.pexpire(`{${app}}:1:data`, HOUR_MS);
    await openProcess(app).store.findNotices?.();
    expect(await lifeOfText()).toBeGreaterThan(366 * DAY_MS - SLOW_MS);
  });

  it("has an end also when that is thousands of years away", async () => {
    const app = newApp();
    const process = openProcess(app);
    const limit = rateAtPace(1, 366 * DAY_MS);
    await process.finish(await process.check(limit), 1e12);
    const ms = (await readLives(app)).get(`1:test:${limit.key}`);
    expect(ms).toBeGreaterThan(1000 * 366 * DAY_MS);
  });

  // Whatever stands in braces decides alone on which server of a cluster a key lies.
  it("say which app in braces and which version of what is stored, and never who the caller is", async () => {
    const app = newApp();
    const limits = defineLimits(
      {
        perUser: rate(3, { hours: 1 }),
        steady: rate(3, { hours: 1 }, { burst: 2 }),
        open: concurrency(3),
        signIns: failures(3, { hours: 1 }),
        monthly: quota(3, Every.MONTH),
        guesses: rate(1, { hours: 1 }, { block: { for: { hours: 1 } } }),
      },
      { store: redis(client, { app }) },
    );
    const who = {
      perUser: "secret-token",
      steady: "secret-token",
      open: "secret-token",
      signIns: "secret-token",
      monthly: "secret-token",
    };
    for (let i = 0; i < 2; i++) void (await limits.take({ guesses: "secret-token" })).ok;
    const work = await limits.hold(who);
    if (!work.ok) throw new Error(`refused by ${work.limit}`);
    const keys = [...(await readLives(app)).keys()];
    expect(keys.filter((key) => !key.startsWith("1:"))).toEqual([]);
    // Each letter of a key takes memory for every caller, so a rate says nothing of its kind.
    expect(keys).toContainEqual(expect.stringMatching(/^1:limits:steady:[\w-]{16}:[\d.]+$/));
    const names = keys.map((key) => key.split(":").at(-1));
    expect(names).toEqual(expect.arrayContaining(["places", "period", "block"]));
    const dumps = await Promise.all(keys.map((key) => client.dump(`{${app}}:${key}`)));
    expect([...keys, ...dumps].filter((text) => text.includes("secret"))).toEqual([]);
    await work.end({ failed: false });
    await limits.close({ within: { seconds: 0 } });
  });

  it("are apart when a rate becomes failures of the same name, so no request is taken for a failure", async () => {
    const store = redis(client, { app: newApp() });
    const openRate = () => defineLimits({ signIns: rate(3, { hours: 1 }) }, { store });
    const close = { within: { seconds: 0 } };
    const before = openRate();
    for (let i = 0; i < 3; i++) void (await before.take({ signIns: "ada" })).ok;
    await before.close(close);
    const limits = defineLimits({ signIns: failures(3, { hours: 1 }) }, { store });
    const attempt = await limits.hold({ signIns: "ada" });
    if (attempt.ok) await attempt.end({ failed: true });
    expect((await limits.inspect({ signIns: "ada" })).signIns?.left).toBe(2);
    await limits.close(close);
    const after = openRate();
    expect((await after.inspect({ signIns: "ada" })).signIns?.left).toBe(0);
    await after.close(close);
  });

  it("are apart for two apps, and for two limiters of one app with the same limit", async () => {
    const [shop, blog] = [newApp(), newApp()];
    const open = (app: string, name: string) =>
      defineLimits({ perUser: rate(2, { hours: 1 }) }, { name, store: redis(client, { app }) });
    const all = [open(shop, "api"), open(shop, "jobs"), open(blog, "api")];
    for (const limits of all) {
      const taken = [];
      for (let i = 0; i < 3; i++) taken.push((await limits.take({ perUser: "ada" })).ok);
      expect(taken).toEqual([true, true, false]);
    }
    expect(() => open(shop, "api")).toThrow(/"api"/);
    for (const limits of all) await limits.close({ within: { seconds: 0 } });
  });

  // Of an end only the last bytes are stored. With one too few, the first one would end with the last.
  it.each([
    { periodMs: 256, groupMs: 1 },
    { periodMs: 65_536, groupMs: 1 },
    { periodMs: 2 ** 32, groupMs: 1 },
    { periodMs: 2560, groupMs: 10 },
  ])("tell the first request of $periodMs ms from the last, in steps of $groupMs", async (row) => {
    const { periodMs, groupMs } = row;
    const { send, openProcess, app } = openBoth(client, clock);
    const process = openProcess(redis(send, { app }));
    const limit = exactRate(5, periodMs, { groupMs });
    const start = 1_800_000_000_000;
    clock.now = start + 0.5;
    await process.check(limit);
    clock.now = start + periodMs + 0.25;
    await process.check(limit);
    expect(await process.left(limit)).toBe(3);
    clock.now = start + periodMs + groupMs;
    expect(await process.left(limit)).toBe(4);
  });

  it("lose what is over with a refusal, once it is much", async () => {
    const { send, openProcess, app } = openBoth(client, clock);
    const process = openProcess(redis(send, { app }));
    const full = exactRate(1, HOUR_MS, { key: "full" });
    const many = exactRate(1000, 60_000, { key: "many", groupMs: 1000 });
    const start = 1_800_000_000_000;
    clock.now = start;
    await process.check(full);
    for (let i = 0; i < 20; i++) {
      clock.now = start + 1000 * i;
      await process.check(many);
    }
    const lengths = [];
    for (const over of [8, 9, 19]) {
      clock.now = start + 60_000 + 1000 * (over - 1);
      const { admitted, limits } = await process.check([full, many]);
      expect([admitted, limits[1]?.left]).toEqual([false, 1000 - (20 - over)]);
      lengths.push(await client.strlen(`{${app}}:1:test:many`));
    }
    const lengthWith = (groups: number) => HEAD + 2 + 3 * groups;
    expect(lengths).toEqual([20, 11, 1].map(lengthWith));
    expect(await client.pttl(`{${app}}:1:test:many`)).toBeGreaterThan(0);
  });

  const twice: Steps = async (process, limit) => {
    await process.check(limit);
    clock.now += 1000;
    await process.check(limit);
  };
  // Has a published version stored it otherwise? Then raise `FORMAT` in `redis-store.ts`, and only then change a row.
  // What is kept of a call is left out, since only the process that has sent it reads it.
  it.each<{ what: string; limit: StoreLimit; steps?: Steps; stored: Stored }>([
    {
      what: "a rate that counts exactly",
      limit: exactRate(5, HOUR_MS),
      stored: { "exact-rate": "58427a318934268000933e80934268" },
    },
    {
      what: "a large one",
      limit: exactRate(1000, HOUR_MS, { groupMs: 10 }),
      stored: { "exact-rate": "5a4244f46dc35200000002db86400001db86a40001" },
    },
    {
      what: "a rate at a pace",
      limit: rateAtPace(5, HOUR_MS),
      stored: { "rate-at-pace": "013ffffa4fa4fa4fa5427a3185c53e800041c5752a00000000" },
    },
    {
      what: "a paused rate",
      limit: exactRate(5, HOUR_MS),
      steps: async (process, limit) => {
        await twice(process, limit);
        await process.pause(limit, 5000);
      },
      stored: {
        "exact-rate":
          "020000000000000000427a3185c53e800041c5752a00000000427a3185c6770000427a3189342680004000000000000000427a318933e800003ff0000000000000427a3189342680003ff0000000000000",
      },
    },
    {
      what: "a block",
      limit: exactRate(1, HOUR_MS, { block: BLOCK }),
      stored: {
        "exact-rate": "58427a318933e80000933e80",
        "exact-rate:block": "1800003600000 1 1800004200000 1800000001000",
      },
    },
    {
      what: "a quota",
      limit: longQuota(5),
      stored: { "quota:period": "4102444800000 2 1800000000000" },
    },
    {
      what: "open attempts",
      limit: exactFailures(5, HOUR_MS),
      stored: {
        "exact-failures:places":
          "id.1:1 1800000600000 id.2:1 1800000601000 # 1000000000000002 @ 1001800000001000",
      },
    },
    {
      what: "open work, and whose turn it is",
      limit: openWork(2),
      steps: async (process, limit) => {
        await twice(process, limit);
        await process.inspect({ ...limit, waitedMs: 3000 });
      },
      stored: {
        "open-work:places":
          "next:id:1799999998000:1:-:0 -1800000001600 id.1:1 1800000600000 id.2:1 1800000601000 # 1000000000000002 @ 1001800000001000",
      },
    },
  ])("hold what every version with this number understands: $what", async (row) => {
    const { limit, steps = twice, stored } = row;
    const { send, openProcess, app } = openBoth(client, clock);
    clock.now = 1_800_000_000_000;
    await steps(openProcess(redis(send, { app })), limit);
    const start = `{${app}}:1:test:`;
    const keys = await client.keys(`${start}*`);
    const texts = await Promise.all(keys.map(readText));
    expect(Object.fromEntries(keys.map((key, i) => [key.slice(start.length), texts[i]]))).toEqual(
      stored,
    );
  });

  /** The first byte, eight for when the last one ends, and then the total and the groups. */
  const HEAD = 9;
  it.each([
    { size: 100, seconds: 60, most: HEAD + 100 * 2 },
    { size: 127, seconds: 365 * 86_400, most: HEAD + 127 * 8 },
    { size: 128, seconds: 60, most: HEAD + 1 + 122 * 2 },
    { size: 1000, seconds: 60, most: HEAD + 2 + 122 * 3 },
    { size: 1_000_000, seconds: 86_400, most: HEAD + 3 + 122 * 4 },
  ])("take few bytes, however many requests there were: $size in $seconds s", async (row) => {
    const { size, seconds, most } = row;
    let ahead = 0;
    const app = newApp();
    const store = redis(
      sendWithClock(client, () => ahead),
      { app },
    );
    const limits = defineLimits({ perUser: rate(size, { seconds }) }, { store });
    let longest = 0;
    for (let i = 0; i < 400; i++) {
      ahead += (seconds * 1000) / Math.min(size, 300);
      void (await limits.take({ perUser: "ada" })).ok;
      const [key = ""] = await client.keys(`{${app}}:1:limits:perUser:*`);
      longest = Math.max(longest, await client.strlen(key));
    }
    expect(longest).toBeGreaterThan(most * 0.95);
    expect(longest).toBeLessThanOrEqual(most);
    await limits.close({ within: { seconds: 0 } });
  });
});
