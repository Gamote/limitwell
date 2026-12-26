import { Redis } from "ioredis";
import type { Store } from "limitwell/store";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  everyCountOverTime,
  exactRate,
  longQuota,
  openWork,
} from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { newApp, openStoresOn } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

const APART_MS = 5000;

describe.each(programs)("on $name", (program) => {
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
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const openProcesses = () => {
    const app = newApp();
    const clock = new TestClock();
    return [
      new StoreProcess(redis(client, { app }), "test", clock),
      new StoreProcess(redis(client, { app }), "test", clock),
    ] as const;
  };

  it.each([-APART_MS, APART_MS])(
    "two processes agree on every count when their clocks are %i ms apart",
    async (apartMs) => {
      const [one, two] = openProcesses();
      const limits = [...everyCountOverTime(2, HOUR_MS).map(({ limit }) => limit), longQuota(2)];
      for (const limit of limits) {
        await one.take({ ...limit, units: 2 });
        const now = Date.now();
        vi.setSystemTime(now + apartMs);
        const seen = await two.inspect(limit);
        vi.setSystemTime(now);
        const own = await one.inspect(limit);
        expect(seen.left).toBe(0);
        expect(own.left).toBe(0);
        expect(Number(seen.waitMs)).toBeGreaterThanOrEqual(Number(own.waitMs));
      }
    },
  );

  it.each([-APART_MS, APART_MS])(
    "two processes lose no place when their clocks are %i ms apart",
    async (apartMs) => {
      const [one, two] = openProcesses();
      const limit = openWork(2);
      const work = await one.check(limit, HOUR_MS);
      const short = await one.check(limit, APART_MS / 2);
      vi.setSystemTime(Date.now() + apartMs);
      expect((await two.check(limit)).admitted).toBe(false);
      expect(await one.renew([{ work }, { work: short }])).toEqual([]);
    },
  );

  it("what was used before the clock of the server went back isn't given back, and nobody waits longer for it", async () => {
    const { stores, moveClock, close } = await openStoresOn(() => server)(1);
    const process = new StoreProcess(stores[0] as Store, "test", new TestClock());
    const limit = exactRate(20, 1000, { units: 5 });
    const work = await process.check(limit);
    // Further than a count of this length can tell its charges apart.
    await moveClock?.(-100_000);
    await process.check(limit);
    await moveClock?.(500);
    await process.finish(work, 0);
    await moveClock?.(300);
    const { left, waitMs } = await process.inspect({ ...limit, units: 20 });
    expect(left).toBe(10);
    expect(waitMs).toBeLessThanOrEqual(200);
    close?.();
  });
});
