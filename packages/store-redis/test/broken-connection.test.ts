import { Redis } from "ioredis";
import { Valkey } from "iovalkey";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { exactRate, openWork, rateAtPace } from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { type Network, openNetwork } from "./network.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import { type Lateness, withLateAnswers } from "./short-script.ts";

/** Those that send a command again by themselves when they have lost its answer. */
const clients = [
  { name: "ioredis", open: (socket: string) => new Redis(socket) },
  { name: "iovalkey", open: (socket: string) => new Valkey(socket) },
];

describe.each(programs)("when the connection to $name breaks before the answer", (program) => {
  let server: RedisServer;
  let network: Network;
  beforeAll(async () => {
    server = await startServer(program);
  });
  beforeEach(async () => {
    network = await openNetwork(server.socket);
  });
  afterEach(() => network.close());
  afterAll(() => server.close());

  describe.each(clients)("$name sends the command again", ({ open }) => {
    let client: Redis | Valkey;
    let process: StoreProcess;
    let connections: number;
    let late: Lateness;
    beforeEach(() => {
      connections = 0;
      client = open(network.socket);
      client.on("connect", () => {
        connections++;
      });
      late = { isOn: false };
      const store = withLateAnswers(redis(client, { app: newApp() }), late);
      process = new StoreProcess(store, "test", new TestClock());
    });
    afterEach(() => client.disconnect());

    it.each([
      { what: "a rate that counts exactly", limit: exactRate(10, HOUR_MS, { units: 3 }) },
      { what: "a rate at a pace", limit: rateAtPace(10, HOUR_MS, { units: 3 }) },
    ])("and a check and a correction count once: $what", async ({ limit }) => {
      // So that the scripts go by their names from here on.
      await process.finish(await process.check(limit), 2);
      network.loseNextAnswer();
      const checked = await process.check(limit);
      expect(checked).toMatchObject({ admitted: true, first: { charged: true, left: 5 } });
      expect(connections).toBe(2);
      network.loseNextAnswer();
      await process.finish(checked, 1);
      expect(connections).toBe(3);
      expect(await process.left(limit)).toBe(7);
      await process.finish(checked, 0);
      expect(await process.left(limit)).toBe(8);
    });

    const simple = [exactRate(10, HOUR_MS), rateAtPace(10, HOUR_MS, { key: "pace" }), openWork(10)];
    it.each([
      { what: "a rate that counts exactly", limits: simple.slice(0, 1) },
      { what: "a rate at a pace", limits: simple.slice(1, 2) },
      { what: "open work", limits: simple.slice(2) },
      { what: "all three", limits: simple },
    ])("and a check that counts 1 does so once: $what", async ({ limits }) => {
      await process.check(limits);
      network.loseNextAnswer();
      const checked = await process.check(limits);
      expect(connections).toBe(2);
      expect(checked.admitted).toBe(true);
      expect(checked.limits.map(({ charged, left }) => [charged, left])).toEqual(
        limits.map(() => [true, 8]),
      );
      network.loseNextAnswer();
      await process.finish(checked, 0, 0, 0);
      expect(connections).toBe(3);
      for (const limit of limits) expect(await process.left(limit), limit.key).toBe(9);
    });

    it.each([
      { what: "a rate that counts exactly", limits: simple.slice(0, 1) },
      { what: "a rate at a pace", limits: simple.slice(1, 2) },
      { what: "open work", limits: simple.slice(2) },
      { what: "all three", limits: simple },
    ])("and a check is answered also when nobody waits any more: $what", async ({ limits }) => {
      await process.check(limits);
      await process.store.inspect(limits, { signal: new AbortController().signal });
      network.loseNextAnswer();
      late.isOn = true;
      const checked = await process.check(limits);
      late.isOn = false;
      // Only by this answer the caller can give back what it was charged.
      await process.finish(checked, 0, 0, 0);
      expect(connections).toBe(2);
      for (const limit of limits) expect(await process.left(limit), limit.key).toBe(9);
    });

    it("and what was still held back counts once", async () => {
      const limit = rateAtPace(10, HOUR_MS);
      await process.check(limit);
      const checks = [process.check(limit), process.check(limit)];
      expect(client.stream.writableLength).toBeGreaterThan(0);
      client.stream.destroy();
      const checked = await Promise.all(checks);
      expect(checked.map(({ admitted }) => admitted)).toEqual([true, true]);
      expect(connections).toBe(2);
      expect(await process.left(limit)).toBe(7);
    });

    it("and a place is taken once and given back once", async () => {
      const limit = openWork(3);
      await process.check(limit);
      network.loseNextAnswer();
      const work = await process.check(limit);
      expect(await process.left(limit)).toBe(1);
      network.loseNextAnswer();
      expect(await process.renew([{ work }])).toEqual([]);
      network.loseNextAnswer();
      await process.finish(work);
      expect(await process.left(limit)).toBe(2);
      expect(connections).toBe(4);
    });
  });
});
