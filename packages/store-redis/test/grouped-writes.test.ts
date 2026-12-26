import { setImmediate } from "node:timers/promises";
import { Redis } from "ioredis";
import { Valkey } from "iovalkey";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rateAtPace } from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

const clients = [
  { name: "ioredis", open: (socket: string) => new Redis(socket) },
  { name: "iovalkey", open: (socket: string) => new Valkey(socket) },
];

describe.each(programs)("commands that go to $name together", (program) => {
  let server: RedisServer;
  beforeAll(async () => {
    server = await startServer(program);
  });
  afterAll(() => server.close());

  describe.each(clients)("with $name", ({ open }) => {
    let client: Redis | Valkey;
    let process: StoreProcess;
    beforeEach(async () => {
      client = open(server.socket);
      process = new StoreProcess(redis(client, { app: newApp() }), "test", new TestClock());
      // So that Redis knows the script, and one command is enough from here on.
      await process.check(rateAtPace(10, HOUR_MS, { key: "first" }));
      // The store asks something after its first answer, and that has to be over: each test begins a new turn.
      await setImmediate();
    });
    afterEach(() => client.disconnect());

    it("keep their order with those of the app, and all leave with the turn", async () => {
      const before = await client.dbsize();
      const sizes = [client.dbsize()];
      const checks = ["ada", "bob"].map((key) => {
        const check = process.check(rateAtPace(10, HOUR_MS, { key }));
        sizes.push(client.dbsize());
        return check;
      });
      expect(client.stream.writableLength).toBeGreaterThan(0);
      await setImmediate();
      expect(client.stream.writableLength).toBe(0);
      // Each check stores one count, and each question of the app sees those before it.
      expect(await Promise.all(sizes)).toEqual([before, before + 1, before + 2]);
      expect((await Promise.all(checks)).map(({ admitted }) => admitted)).toEqual([true, true]);
    });

    it("leave also when a test has stopped every timer", async () => {
      vi.useFakeTimers({ toFake: ["setImmediate", "setTimeout", "setInterval"] });
      try {
        const checked = await process.check(rateAtPace(10, HOUR_MS, { key: "ada" }));
        expect(checked.admitted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
