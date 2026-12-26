import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exactRate } from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { openStoresOn } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

describe.each(programs)("the time to wait that $name tells", (program) => {
  let server: RedisServer;
  let opened: Awaited<ReturnType<ReturnType<typeof openStoresOn>>>;
  let process: StoreProcess;
  beforeAll(async () => {
    server = await startServer(program);
    opened = await openStoresOn(() => server)(1);
    const [store] = opened.stores;
    if (store === undefined) throw new Error("no store was opened");
    process = new StoreProcess(store, "test", new TestClock(opened.moveClock));
  });
  afterAll(async () => {
    await opened.close?.();
    await server.close();
  });

  it.each([
    ["one by one", 1],
    ["in groups", 200],
  ])("is the exact one, with nothing added for a timer that is early, %s", async (_, size) => {
    const limit = exactRate(size, HOUR_MS, { key: `exact ${size}` });
    await process.check({ ...limit, units: size });
    // The short script answers the first, and the large one the second.
    const { first: short } = await process.check(limit);
    const { first: large } = await process.check({ ...limit, tellFrees: true });
    expect(short.waitMs).toBe(short.fullAgainMs);
    expect(large.waitMs).toBe(large.fullAgainMs);
    expect(large.frees).toEqual([[large.fullAgainMs, size]]);
  });

  it("is that of as many units as are asked for, however many charges they are made of", async () => {
    const limit = exactRate(10, HOUR_MS, { key: "many" });
    for (let i = 0; i < 10; i++) {
      await process.check(limit);
      await opened.moveClock?.(1000);
    }
    const asked = Array.from({ length: 10 }, (_, i) => ({ ...limit, units: i + 1 }));
    const waits = (await process.inspectAll(asked)).map(({ waitMs }) => Number(waitMs));
    const later = waits.slice(1).map((wait, i) => wait - (waits[i] ?? 0));
    expect(Math.min(...later)).toBeGreaterThanOrEqual(1000);
  });
});
