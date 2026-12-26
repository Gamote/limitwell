import { Redis } from "ioredis";
import type { StoreLimit } from "limitwell/store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exactFailures,
  exactRate,
  failuresAtPace,
  longQuota,
  openWork,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

/** What a script asks of Redis for one limit, at most. The number says the same on every computer, and a time doesn't. */
const COMMANDS_FOR_A_LIMIT = 9;
const COMMANDS_FOR_A_BLOCK = 1;
/** The clock, and whether the call has come before. */
const COMMANDS_FOR_A_CALL = 4;

const BLOCK = { firstMs: HOUR_MS, mostMs: HOUR_MS };

const kinds = [
  { what: "a rate that counts exactly", create: exactRate },
  { what: "a rate at a pace", create: rateAtPace },
  { what: "failures that count exactly", create: exactFailures },
  { what: "failures at a pace", create: failuresAtPace },
  { what: "open work", create: (size: number) => openWork(size) },
  { what: "a quota", create: (size: number) => longQuota(size) },
  {
    what: "a rate that counts exactly, with a block",
    create: (size: number, periodMs: number) => exactRate(size, periodMs, { block: BLOCK }),
  },
];

describe.each(programs)("the work of a check in $name", (program) => {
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

  const openProcess = () =>
    new StoreProcess(redis(client, { app: newApp() }), "test", new TestClock());

  /** How many commands the script gives for this check, and whether it lets it in. */
  const count = async (process: StoreProcess, limits: readonly StoreLimit[]) => {
    await client.config("RESETSTAT");
    const { admitted } = await process.check(limits);
    const stats = await client.info("commandstats");
    const commands = [...stats.matchAll(/^cmdstat_(\S+?):calls=(\d+)/gm)]
      .filter(([, name = ""]) => !/^(config|info|eval|evalsha)\b/.test(name))
      .reduce((sum, [, , calls]) => sum + Number(calls), 0);
    return { admitted, commands };
  };

  it.each(kinds)("doesn't grow with its limits, units and places: $what", async ({ create }) => {
    const process = openProcess();
    const one = create(100_000, HOUR_MS);
    const mostForOne = COMMANDS_FOR_A_LIMIT + (one.block === undefined ? 0 : COMMANDS_FOR_A_BLOCK);
    const most = COMMANDS_FOR_A_CALL + mostForOne;
    expect((await count(process, [one])).commands).toBeLessThanOrEqual(most);
    expect((await count(process, [{ ...one, units: 1000 }])).commands).toBeLessThanOrEqual(most);
    await Promise.all(Array.from({ length: 1000 }, () => process.check(one)));
    expect((await count(process, [one])).commands).toBeLessThanOrEqual(most);

    const eight = Array.from({ length: 8 }, (_, i) => ({ ...one, key: `limit-${i}` }));
    const mostForEight = COMMANDS_FOR_A_CALL + 8 * mostForOne;
    expect((await count(process, eight)).commands).toBeLessThanOrEqual(mostForEight);
  });

  /** The clock, whether the call has come before, and what was answered, for the next time. */
  const CALL = 4;
  it.each([
    { what: "a rate at a pace", limits: [rateAtPace(100, HOUR_MS)], most: CALL + 2 },
    { what: "a rate that counts exactly", limits: [exactRate(100, HOUR_MS)], most: CALL + 2 },
    {
      what: "a large rate",
      limits: [exactRate(1000, HOUR_MS, { groupMs: 30_000 })],
      most: CALL + 2,
    },
    // Its place shows whether it has come before, so nothing else is kept.
    { what: "open work", limits: [openWork(100)], most: 2 + 4 },
    {
      what: "all three",
      limits: [openWork(100), rateAtPace(100, HOUR_MS), exactRate(100, HOUR_MS)],
      most: CALL + 4 + 2 + 2,
    },
  ])("is little when each limit counts 1: $what", async ({ limits, most }) => {
    const process = openProcess();
    // By then the store has the answers to what it asks once.
    for (let i = 0; i < 2; i++) await process.check(limits);
    await process.store.inspect(limits, { signal: new AbortController().signal });
    for (let i = 0; i < 20; i++) {
      const { admitted, commands } = await count(process, limits);
      expect(admitted).toBe(true);
      expect(commands).toBeLessThanOrEqual(most);
    }
  });

  it("doesn't read places that are still open", async () => {
    const process = openProcess();
    const limit = openWork(100);
    for (let i = 0; i < 50; i++) await process.check(limit);
    const monitor = await client.monitor();
    const seen: string[][] = [];
    const done = new Promise<void>((resolve) => {
      monitor.on("monitor", (_time: string, command: string[]) => {
        if (command[0]?.toLowerCase() === "echo") resolve();
        seen.push(command);
      });
    });
    await process.check(limit);
    await client.echo("done");
    await done;
    monitor.disconnect();
    const ranges = seen.filter(([name = ""]) => /^z\w*range/i.test(name));
    expect(ranges.length).toBeGreaterThan(0);
    for (const [name = "", ...values] of ranges) {
      const found = (await client.call(name, ...values)) as unknown[];
      expect(found.flat().length, `${name} ${values.join(" ")}`).toBeLessThanOrEqual(6);
    }
  });

  it.each(kinds)("is less for a refusal than for a request that passes: $what", async (kind) => {
    const process = openProcess();
    const limit = kind.create(3, HOUR_MS);
    const works = [];
    for (let i = 0; i < 3; i++) works.push(await count(process, [limit]));
    // The first one may begin a block.
    await process.check(limit);
    const refused = await count(process, [limit]);
    expect([works[2]?.admitted, refused.admitted]).toEqual([true, false]);
    expect(refused.commands).toBeLessThan(works[2]?.commands ?? 0);
  });
});
