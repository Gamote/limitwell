import { once } from "node:events";
import { inspect as print } from "node:util";
import { Redis } from "ioredis";
import { concurrency, defineLimits, Every, failures, type Notice, quota, rate } from "limitwell";
import { createClient } from "redis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  everyKind,
  everyKindWithPlaces,
  exactRate,
  openWork,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock, waitInRealTime } from "../../limitwell/src/stores/suite/time.ts";
import { type RedisClient, redis } from "../src/index.ts";
import { clientKindsWithPassword } from "./clients.ts";
import { newApp, sendWithClock } from "./open-stores.ts";
import { programs, type RedisServer, setUser, startServer, USER } from "./servers.ts";

function openProcess(client: RedisClient): StoreProcess {
  return new StoreProcess(redis(client, { app: newApp() }), "test", new TestClock());
}

function openLimits(client: RedisClient, app = newApp()) {
  const notices: Notice[] = [];
  const limits = defineLimits(
    {
      perUser: rate(3, { hours: 1 }),
      tokens: rate(100, { hours: 1 }, { counts: "tokens" }),
      steady: rate(100, { hours: 1 }, { counts: "tokens", burst: 50 }),
      open: concurrency(2),
      signIns: failures(3, { hours: 1 }),
      monthly: quota(1000, Every.MONTH, { counts: "tokens" }),
      guesses: failures(1, { hours: 1 }, { block: { for: { hours: 1 } } }),
    },
    { store: redis(client, { app }), log: (notice) => void notices.push(notice) },
  );
  return { limits, notices };
}

describe.each(programs)("$name", (program) => {
  const servers: RedisServer[] = [];
  const clients: Redis[] = [];
  const start = async (...settings: string[]): Promise<RedisServer> => {
    const server = await startServer(program, settings);
    servers.push(server);
    return server;
  };
  const connect = (server: RedisServer, options = {}): Redis => {
    const client = new Redis(server.socket, options);
    clients.push(client);
    return client;
  };
  afterEach(async () => {
    for (const client of clients.splice(0)) client.disconnect();
    for (const server of servers.splice(0)) await server.close();
  });

  describe("that is full", () => {
    let server: RedisServer;
    let process: StoreProcess;
    beforeEach(async () => {
      server = await start();
      process = openProcess(connect(server));
    });
    const fill = () => server.send("CONFIG", "SET", "maxmemory", "1");

    it.each(everyKind(5, HOUR_MS))(
      "fails a check, and doesn't refuse it: $what",
      async ({ limit }) => {
        await process.check(limit);
        await fill();
        await expect(process.check(limit)).rejects.toThrow("OOM");
      },
    );

    it("lets somebody in who has waited, although it can't say who is next", async () => {
      const limit = openWork(1, { key: "work" });
      const app = newApp();
      const [one, other] = [1, 2].map(() => {
        return new StoreProcess(redis(connect(server), { app }), "test", new TestClock());
      }) as [StoreProcess, StoreProcess];
      const running = await one.check({ ...limit, waitedMs: 0 });
      await fill();
      expect(await other.inspect({ ...limit, waitedMs: 5000 })).toMatchObject({
        room: false,
        left: 0,
      });
      expect((await other.check({ ...limit, waitedMs: 5000 })).admitted).toBe(false);
      await one.finish(running);
      // As without anybody who waits: it takes nobody new, and says so.
      await expect(other.check({ ...limit, waitedMs: 5000 })).rejects.toThrow("OOM");
      await server.send("CONFIG", "SET", "maxmemory", "0");
      expect((await other.check({ ...limit, waitedMs: 5000 })).admitted).toBe(true);
    });

    // The short script decides what costs 1, and the large one the rest.
    it.each([1, 2])(
      "lets a caller in again at an exact rate, as soon as something is over: a cost of %i",
      async (units) => {
        let aheadMs = 0;
        const store = redis(
          sendWithClock(connect(server), () => aheadMs),
          { app: newApp() },
        );
        const caller = new StoreProcess(store, "test", new TestClock());
        const limit = exactRate(10, HOUR_MS, { units });
        const pace = rateAtPace(10, HOUR_MS, { key: "pace", units });
        await caller.check(limit);
        aheadMs = 0.5 * HOUR_MS;
        await caller.check(limit);
        await fill();
        await expect(caller.check(limit)).rejects.toThrow("OOM");
        aheadMs = 1.2 * HOUR_MS;
        const left = 10 - 2 * units;
        expect(await caller.check(limit)).toMatchObject({ admitted: true, first: { left } });
        aheadMs = 1.7 * HOUR_MS;
        // All limits of a request are counted or none, also when something is over at one of them.
        await expect(caller.check([pace, limit])).rejects.toThrow("OOM");
        expect([await caller.left(limit), await caller.left(pace)]).toEqual([10 - units, 10]);
      },
    );

    it.each([1, 2])(
      "gains no room by forgetting checks that were answered: a cost of %i",
      async (units) => {
        const client = connect(server);
        await client.ping();
        const caller = new StoreProcess(redis(client, { app: newApp() }), "test", new TestClock());
        const roomy = exactRate(1000, HOUR_MS);
        for (let i = 1; i < 128; i++) await caller.check(roomy);
        await fill();
        // With this one the key of those before it can go.
        const limit = exactRate(10, HOUR_MS, { key: "other", units });
        await expect(caller.check(limit)).rejects.toThrow("OOM");
        expect(await caller.left(limit)).toBe(10);
      },
    );

    it("refuses also beside much that is over", async () => {
      let aheadMs = 0;
      const store = redis(
        sendWithClock(connect(server), () => aheadMs),
        { app: newApp() },
      );
      const caller = new StoreProcess(store, "test", new TestClock());
      const full = exactRate(1, HOUR_MS, { key: "full" });
      const many = exactRate(1000, 60_000, { key: "many", groupMs: 1000 });
      await caller.check(full);
      for (; aheadMs < 20_000; aheadMs += 1000) await caller.check(many);
      await fill();
      aheadMs = 75_000;
      expect(await caller.check([full, many])).toMatchObject({ admitted: false });
    });

    it("decides at an exact rate also when its clock went back", async () => {
      let aheadMs = 0;
      const store = redis(
        sendWithClock(connect(server), () => aheadMs),
        { app: newApp() },
      );
      const caller = new StoreProcess(store, "test", new TestClock());
      const roomy = exactRate(2, HOUR_MS, { key: "roomy" });
      const full = exactRate(1, HOUR_MS, { key: "full" });
      for (const limit of [roomy, full]) await caller.check(limit);
      await fill();
      aheadMs = -60_000;
      expect(await caller.check(roomy)).toMatchObject({ admitted: true });
      expect(await caller.check(full)).toMatchObject({ admitted: false });
    });

    it.each(everyKind(5, HOUR_MS))(
      "forgets a caller, also one who has used nothing: $what",
      async ({ limit }) => {
        await process.take({ ...limit, units: 5 });
        await fill();
        const isOpenWork = limit.kind === "CONCURRENCY";
        expect(await process.reset(limit)).toBe(!isOpenWork);
        expect(await process.left(limit)).toBe(isOpenWork ? 0 : 5);
        expect(await process.reset(limit)).toBe(false);
      },
    );

    it.each(everyKindWithPlaces(5, HOUR_MS))(
      "lets work go on and end, and counts what failed: $what",
      async ({ limit }) => {
        const works = [await process.check(limit), await process.check(limit)];
        await fill();
        for (const work of works) expect(await process.renew([{ work }])).toEqual([]);
        for (const work of works) await process.finish(work, 1);
        expect(await process.left(limit)).toBe(limit.kind === "FAILURES" ? 3 : 5);
      },
    );
  });

  it("that is full renews every place that is there, also after one that is gone", async () => {
    const server = await start();
    const client = connect(server);
    const process = openProcess(client);
    const limit = openWork(5);
    const [gone, there] = [await process.check(limit), await process.check(limit, 60_000)];
    await process.finish(gone, 0);
    await server.send("CONFIG", "SET", "maxmemory", "1");
    const renewed = await process.renew([{ work: gone, putBack: true }, { work: there }], HOUR_MS);
    expect(renewed).toEqual([0]);
    const [key = ""] = await client.keys("*:places");
    expect(await client.pttl(key)).toBeGreaterThan(HOUR_MS / 2);
    const ends = (await client.zrange(key, 0, 0, "WITHSCORES")) as readonly unknown[];
    expect(Number(ends.flat()[1])).toBeGreaterThan(Date.now() + HOUR_MS / 2);
  });

  it("that came back empty between two requests is reported to every limiter", async () => {
    const server = await start();
    const client = connect(server);
    client.on("error", () => {});
    const store = redis(client, { app: newApp() });
    const told: string[] = [];
    const open = (name: string) =>
      defineLimits(
        { perUser: rate(3, { hours: 1 }) },
        { name, store, log: ({ message }) => void told.push(`${name}: ${message}`) },
      );
    const [api, jobs] = [open("api"), open("jobs")];
    void (await api.take({ perUser: "ada" })).ok;
    void (await jobs.take({ perUser: "ada" })).ok;
    // Else Redis may be gone before the store has seen what is there now.
    await store.findNotices?.();
    await server.kill();
    await server.start();
    if (client.status !== "ready") await once(client, "ready");
    void (await api.take({ perUser: "ada" })).ok;
    await expect
      .poll(() => told.toSorted())
      .toEqual([
        expect.stringMatching(/^api: .*without its counts/),
        expect.stringMatching(/^jobs: .*without its counts/),
      ]);
  });

  it("that has forgotten its scripts gets them again, and the count goes on", async () => {
    const server = await start();
    const process = openProcess(connect(server));
    const limit = exactRate(5, HOUR_MS);
    await process.check(limit);
    await process.check(limit);
    await server.send("SCRIPT", "FLUSH");
    expect((await process.check(limit)).first.left).toBe(2);
  });

  it("gets a script in full once, and then only its name", async () => {
    const client = connect(await start());
    const sent: string[] = [];
    const process = openProcess(([command = "", ...values]) => {
      sent.push(`${command} ${values[0]?.length ?? 0}`);
      return client.call(command, ...values);
    });
    await process.check(openWork(9));
    // Its name comes beside the answer.
    await process.store.inspect([openWork(9)], neverAborts());
    sent.length = 0;
    for (let i = 0; i < 5; i++) await process.check(openWork(9));
    expect(sent).toEqual(Array(5).fill("evalsha 40"));
  });

  it.each([
    { policy: "volatile-lru", memory: "50mb", told: 1 },
    { policy: "allkeys-lru", memory: "50mb", told: 1 },
    { policy: "noeviction", memory: "50mb", told: 0 },
    { policy: "volatile-lru", memory: "0", told: 0 },
  ])("with $policy and $memory of memory is reported $told times", async (settings) => {
    const { policy, memory, told } = settings;
    const server = await start("--maxmemory-policy", policy, "--maxmemory", memory);
    const { limits, notices } = openLimits(connect(server));
    for (let i = 0; i < 3; i++) {
      void (await limits.take({ perUser: "ada" })).ok;
      await limits.inspect({ perUser: "ada" });
    }
    expect(notices.map(({ code }) => code)).toEqual(Array(told).fill("STORE_FORGETS"));
  });

  it("needs only the rights that are documented, and says nothing without INFO", async () => {
    const server = await start("--maxmemory-policy", "volatile-lru", "--maxmemory", "50mb");
    await server.send("ACL", ...setUser("shop", { without: "+info" }));
    const client = connect(server, { ...USER, enableReadyCheck: false });
    const { limits, notices } = openLimits(client, "shop");
    const who = { tokens: "ada", steady: "ada", monthly: "ada", open: "ada", signIns: "ada" };
    for (const [estimate, cost] of [
      [10, 5],
      [10, 200],
    ] as const) {
      const work = await limits.hold(who, { cost: { tokens: estimate } });
      if (!work.ok) throw new Error(`refused by ${work.limit}`);
      work.setCost({ tokens: cost });
      work.setCost({ tokens: cost - 1 });
      await work.end({ failed: true });
    }
    const guess = await limits.hold({ guesses: "ada" });
    if (guess.ok) await guess.end({ failed: true });
    expect((await limits.hold({ guesses: "ada" })).ok).toBe(false);
    void (await limits.take({ perUser: "ada" })).ok;
    await limits.pause({ perUser: "ada" }, { minutes: 1 });
    expect((await limits.inspect(who)).signIns?.left).toBe(1);
    // Work that lives on, and then ends with its process.
    const process = new StoreProcess(redis(client, { app: "shop" }), "test", new TestClock());
    const work = await process.check(openWork(1));
    expect((await process.renewWork(work, 1)).isGone).toBe(false);
    await waitInRealTime(5);
    expect((await process.check(openWork(1))).admitted).toBe(true);
    // Work that somebody waits for on another server.
    const awaited = { ...openWork(1, { key: "awaited" }), waitedMs: 0 };
    const running = await process.check(awaited);
    const other = new StoreProcess(redis(client, { app: "shop" }), "test", new TestClock());
    expect((await other.inspect({ ...awaited, waitedMs: 5000 })).room).toBe(false);
    await process.finish(running);
    await other.finish(await other.check({ ...awaited, waitedMs: 5000 }));
    const { open: _, ...counted } = who;
    await limits.reset({ ...counted, guesses: "ada", perUser: "ada" });
    // With this setting, node-redis asks by itself whether the server is there.
    const socket = { path: server.socket, tls: false } as const;
    const asking = createClient({ ...USER, socket, pingInterval: 10 }).on("error", () => {});
    await asking.connect();
    const hasAsked = async () => /_ping:/.test(`${await server.send("INFO", "commandstats")}`);
    await vi.waitUntil(hasAsked, { timeout: 50_000, interval: 10 });
    asking.destroy();
    // Each is a list of names and values.
    const denied = (await server.send("ACL", "LOG")) as readonly (readonly unknown[])[];
    const commands = denied.map((entry) => entry[entry.indexOf("object") + 1]);
    const names = commands.map((command) => String(command).split("|")[0]);
    // The second is what the client says about itself when it connects.
    expect(new Set(names)).toEqual(new Set(["info", "client"]));
    expect(notices.map(({ code }) => code)).toEqual(["PAUSED"]);
    await limits.close({ within: { seconds: 0 } });
  });

  it.each(clientKindsWithPassword)(
    "that wants another password than $name has: no log of an app shows the password",
    async ({ open, says }) => {
      const server = await start("--requirepass", "right");
      const { client, close } = open(server.socket, "hunter2");
      const store = redis(client, { app: newApp() });
      const notices: Notice[] = [];
      const limits = defineLimits(
        { perUser: rate(1, { minutes: 1 }) },
        { store, log: (notice) => void notices.push(notice) },
      );
      const answer = await limits.take({ perUser: "ada" });
      const error = await limits.inspect({ perUser: "ada" }).catch((thrown: unknown) => thrown);
      close();
      expect(notices.map(({ code }) => code)).toEqual(["STORE_DOWN"]);
      expect(print(error)).toContain(says);
      const all = { store, limits, answer, notices, error };
      const carried = Object.assign(new Error("of the app", { cause: all }), all);
      const everything = { depth: Infinity, showHidden: true, getters: true };
      for (const one of [...Object.values(all), carried]) {
        expect(JSON.stringify(one)).not.toContain("hunter2");
        expect(print(one, everything)).not.toContain("hunter2");
      }
    },
  );

  it("as a replica says that it can't count", async () => {
    const server = await start();
    const process = openProcess(connect(server));
    const limit = rateAtPace(5, HOUR_MS);
    await process.check(limit);
    await server.send("REPLICAOF", "127.0.0.1", "1");
    await expect(process.check(limit)).rejects.toThrow("the client is connected to a replica");
  });

  it.each([1, 2])("as a replica still refuses who has no room: a cost of %i", async (units) => {
    const server = await start();
    const client = connect(server);
    await client.ping();
    const process = openProcess(client);
    const full = exactRate(units, HOUR_MS, { key: "full", units });
    await process.check(full);
    // The next check has a key to delete, and a replica deletes nothing.
    process.countCallsFrom(128);
    await server.send("REPLICAOF", "127.0.0.1", "1");
    expect((await process.check(full)).admitted).toBe(false);
  });
});

function neverAborts() {
  return { signal: new AbortController().signal };
}
