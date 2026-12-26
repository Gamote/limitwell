import { Redis } from "ioredis";
import type { StoreLimit } from "limitwell/store";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  everyKindWithPlaces,
  exactFailures,
  failuresAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { openStoresOn } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

const MINUTE_MS = 60_000;

describe.each(programs)("when a process dies, $name", (program) => {
  let server: RedisServer;
  let client: Redis;
  let opened: Awaited<ReturnType<ReturnType<typeof openStoresOn>>>;
  let died: StoreProcess;
  let other: StoreProcess;
  let clock: TestClock;
  beforeAll(async () => {
    server = await startServer(program);
    client = new Redis(server.socket);
  });
  afterAll(async () => {
    client.disconnect();
    await server.close();
  });
  beforeEach(async () => {
    await client.flushall();
    opened = await openStoresOn(() => server)(2);
    clock = new TestClock(opened.moveClock);
    const [one, two] = opened.stores.map((store) => new StoreProcess(store, "test", clock));
    if (one === undefined || two === undefined) throw new Error("no store was opened");
    [died, other] = [one, two];
  });
  afterEach(() => opened.close?.());

  const fail = async (limit: StoreLimit, times: number): Promise<void> => {
    for (let i = 0; i < times; i++) await died.finish(await died.check(limit), 1);
  };

  it.each([
    { what: "at a pace", limit: failuresAtPace(10, HOUR_MS), left: 6 },
    { what: "counted exactly", limit: exactFailures(10, HOUR_MS), left: 5 },
  ])(
    "counts its open attempts as failures beside those from before, however late somebody asks: $what",
    async ({ limit, left }) => {
      // Of ten in an hour one comes back every six minutes. All five from before are back after half an hour.
      await fail(limit, 5);
      for (let i = 0; i < 5; i++) await died.check(limit, 5 * MINUTE_MS);
      await clock.waitFor(37 * MINUTE_MS);
      if (limit.countsForMs > 0) await clock.waitFor(24 * MINUTE_MS);
      expect(await other.left(limit)).toBe(left);
    },
  );

  it("counts them from the end of their places, when nothing was used any more by then", async () => {
    const limit = failuresAtPace(10, HOUR_MS);
    await fail(limit, 1);
    for (let i = 0; i < 5; i++) await died.check(limit, 30 * MINUTE_MS);
    await clock.waitFor(37 * MINUTE_MS);
    // 5 are used from the 30th minute on, and one of them is back after 6.
    expect(await other.left(limit)).toBe(6);
  });

  it("counts them also when a renewal has let them live on", async () => {
    const limit = failuresAtPace(10, HOUR_MS);
    await fail(limit, 5);
    const works = [];
    for (let i = 0; i < 5; i++) works.push(await died.check(limit, MINUTE_MS));
    await died.renew(
      works.map((work) => ({ work })),
      20 * MINUTE_MS,
    );
    await clock.waitFor(37 * MINUTE_MS);
    // 5 and 5 are used, less what comes back in 37 minutes.
    expect(await other.left(limit)).toBe(6);
  });

  it("counts them also when another attempt fails meanwhile", async () => {
    const limit = failuresAtPace(10, HOUR_MS);
    const own = await other.check(limit);
    for (let i = 0; i < 5; i++) await died.check(limit, 20 * MINUTE_MS);
    await other.finish(own, 5);
    await clock.waitFor(37 * MINUTE_MS);
    expect(await other.left(limit)).toBe(6);
  });

  it.each(everyKindWithPlaces(2, HOUR_MS))(
    "keeps its places no longer than they last when the clock goes back: $what",
    async ({ limit }) => {
      await died.check({ ...limit, units: 2 }, MINUTE_MS);
      await clock.jump(-2 * HOUR_MS);
      expect((await other.check(limit)).admitted).toBe(false);
      const [key = ""] = await client.keys("*:places");
      expect(await client.pttl(key)).toBeLessThanOrEqual(HOUR_MS + limit.groupMs + 2 * MINUTE_MS);
      await clock.waitFor(MINUTE_MS / 2);
      expect((await other.check(limit)).admitted).toBe(false);
      await clock.waitFor(MINUTE_MS / 2 + 1);
      if (limit.countsForMs + limit.microsecondsPerUnit > 0)
        await clock.waitFor(HOUR_MS + limit.groupMs);
      expect((await other.check(limit)).admitted).toBe(true);
    },
  );

  it.each(everyKindWithPlaces(10, HOUR_MS))(
    "finds a place that was over before the clock went back, and counts it once: $what",
    async ({ limit }) => {
      const failures = limit.countsForMs + limit.microsecondsPerUnit > 0 ? 1 : 0;
      await died.check(limit, MINUTE_MS);
      const work = await other.check(limit, 2 * MINUTE_MS);
      await clock.waitFor(MINUTE_MS + 1);
      await other.renew([{ work }], 9 * HOUR_MS);
      await clock.jump(-3 * HOUR_MS);
      expect(await other.left(limit)).toBe(9 - failures);
      expect((await other.check(limit, 9 * HOUR_MS)).admitted).toBe(true);
      expect(await other.left(limit)).toBe(8 - failures);
      await clock.waitFor(HOUR_MS + limit.groupMs);
      expect(await other.left(limit)).toBe(8);
    },
  );

  it.each(everyKindWithPlaces(4, HOUR_MS))(
    "keeps them no longer also when the first one to come after that is a renewal: $what",
    async ({ limit }) => {
      const work = await other.check(limit, MINUTE_MS);
      await died.check({ ...limit, units: 3 }, MINUTE_MS);
      await clock.jump(-2 * HOUR_MS);
      expect(await other.renew([{ work }], 2 * HOUR_MS)).toEqual([]);
      await clock.waitFor(MINUTE_MS + 1);
      if (limit.countsForMs + limit.microsecondsPerUnit > 0)
        await clock.waitFor(HOUR_MS + limit.groupMs);
      expect(await other.left(limit)).toBe(3);
      expect(await other.renew([{ work }])).toEqual([]);
    },
  );
});
