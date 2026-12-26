import { setImmediate } from "node:timers/promises";
import {
  type Allowed,
  Burst,
  concurrency,
  defineLimits,
  failures,
  LimitError,
  type Notice,
  type Refused,
  rate,
} from "limitwell";
import { createClientPool, createSentinel } from "redis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type RedisClient, redis } from "../src/index.ts";
import {
  clientKinds,
  clusterClientKinds,
  impatientClientKinds,
  prefixingClientKinds,
  unusualClientKinds,
} from "./clients.ts";
import { type RedisCluster, startCluster } from "./clusters.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

const MINUTE_MS = 60_000;

/** When the same request can pass, and nothing for one that has passed. */
function readWait(answer: Allowed<string> | Refused): number | undefined {
  return answer.ok ? undefined : answer.retryAfterMs;
}

describe("a client that can't be used is refused at once", () => {
  const address = { host: "127.0.0.1", port: 1 };
  it.each([
    { what: "a Sentinel", client: createSentinel({ name: "a", sentinelRootNodes: [address] }) },
    { what: "a pool", client: createClientPool() },
  ])("$what of node-redis", ({ client }) => {
    const open = () => redis(client as unknown as RedisClient, { app: "shop" });
    expect(open).toThrow(LimitError);
    expect(open).toThrow(/Pass one client of node-redis/);
  });
});

describe.each(programs)("on $name", (program) => {
  let server: RedisServer;
  let cluster: RedisCluster;
  beforeAll(async () => {
    [server, cluster] = await Promise.all([startServer(program), startCluster(program)]);
  }, 60_000);
  afterAll(() => Promise.all([server?.close(), cluster?.close()]));

  const kinds = [
    ...[...clientKinds, ...unusualClientKinds].map(({ name, open }) => ({
      name,
      open: async () => open(server.socket),
    })),
    ...clusterClientKinds.map(({ name, open }) => ({
      name: `the cluster client of ${name}`,
      open: async () => {
        const opened = open(cluster.nodes);
        await vi.waitUntil(opened.isConnected, { timeout: 50_000, interval: 10 });
        return opened;
      },
    })),
  ];

  it.each(kinds)("every call works with $name", async ({ open }) => {
    const { client, close } = await open();
    const notices: Notice[] = [];
    const limits = defineLimits(
      {
        perUser: rate(2, { hours: 1 }),
        tokens: rate(100, { hours: 1 }, { counts: "tokens" }),
        open: concurrency(1),
        signIns: failures(2, { hours: 1 }),
      },
      { store: redis(client, { app: newApp() }), log: (notice) => void notices.push(notice) },
    );
    const who = { tokens: "ada", open: "ada", signIns: "ada" };
    try {
      const work = await limits.hold(who, { cost: { tokens: 10 } });
      if (!work.ok) throw new Error(`refused by ${work.limit}`);
      expect(await limits.hold(who, { cost: { tokens: 10 } })).toMatchObject({ limit: "open" });
      work.setCost({ tokens: 30 });
      await work.end({ failed: true });
      const taken = [];
      for (let i = 0; i < 3; i++) taken.push((await limits.take({ perUser: "ada" })).ok);
      expect(taken).toEqual([true, true, false]);
      expect(await limits.inspect({ ...who, perUser: "ada" })).toMatchObject({
        perUser: { left: 0 },
        tokens: { left: 70 },
        open: { left: 1 },
        signIns: { left: 1 },
      });
      expect(await limits.reset({ perUser: "ada" })).toBe(true);
      await limits.pause({ tokens: "ada" }, { minutes: 1 });
      expect(await limits.inspect({ perUser: "ada", tokens: "ada" })).toMatchObject({
        perUser: { left: 2 },
        tokens: { left: 0 },
      });
      expect(notices.map(({ code }) => code)).toEqual(["PAUSED"]);
    } finally {
      await limits.close({ within: { seconds: 0 } });
      close();
    }
  });

  it.each(kinds)("a pace and open work by themselves work with $name", async ({ open }) => {
    const { client, close } = await open();
    const notices: Notice[] = [];
    const limits = defineLimits(
      {
        steady: rate(3, { hours: 3 }, { burst: Burst.WHOLE_LIMIT, counts: "units" }),
        open: concurrency(1),
      },
      { store: redis(client, { app: newApp() }), log: (notice) => void notices.push(notice) },
    );
    const one = { cost: { units: 1 } };
    try {
      const work = await limits.hold({ open: "ada" });
      expect((await limits.hold({ open: "ada" })).ok).toBe(false);
      if (work.ok) await work.end();
      expect((await limits.hold({ open: "ada" })).ok).toBe(true);

      const chat = await limits.hold({ steady: "ada" }, one);
      if (!chat.ok) throw new Error("refused");
      expect(chat.limits.steady).toMatchObject({ left: 2 });
      chat.setCost({ units: 2 });
      await chat.end();
      expect((await limits.take({ steady: "ada" }, one)).ok).toBe(true);
      // An hour for each, without what has passed since the first one.
      expect(readWait(await limits.take({ steady: "ada" }, one))).toBeGreaterThan(50 * MINUTE_MS);

      await limits.pause({ steady: "bob" }, { minutes: 1 });
      expect(readWait(await limits.take({ steady: "bob" }, one))).toBeGreaterThan(MINUTE_MS / 2);
      // An answer that can't be read would leave the counting to this process.
      expect(notices.map(({ code }) => code)).toEqual(["PAUSED"]);
    } finally {
      await limits.close({ within: { seconds: 0 } });
      close();
    }
  });

  it.each(prefixingClientKinds)(
    "all keys begin the same, also when Redis has forgotten the scripts: $name",
    async ({ open, before }) => {
      const { client, close } = open(server.socket);
      const app = newApp();
      const limits = defineLimits(
        {
          perUser: rate(6, { hours: 1 }),
          steady: rate(6, { hours: 1 }, { burst: Burst.WHOLE_LIMIT }),
          open: concurrency(1),
          signIns: failures(9, { hours: 1 }),
        },
        { store: redis(client, { app }) },
      );
      const who = { perUser: "ada", steady: "ada", open: "ada", signIns: "ada" };
      const work = async () => {
        const held = await limits.hold(who);
        if (held.ok) await held.end({ failed: true });
        return held.ok;
      };
      const readKeys = async () => (await server.send("KEYS", `*{${app}}*`)) as string[];
      const taken = [];
      for (let i = 0; i < 7; i++) {
        if (i === 3) await server.send("SCRIPT", "FLUSH");
        taken.push(await work());
      }
      expect(taken).toEqual([true, true, true, true, true, true, false]);
      await limits.pause({ steady: "ada" }, { minutes: 1 });
      await limits.reset({ perUser: "ada" });
      // It comes by itself, beside the answers.
      await vi.waitUntil(async () => (await readKeys()).some((key) => key.endsWith(":data")));
      expect((await readKeys()).filter((key) => !key.startsWith(`${before}{${app}}`))).toEqual([]);
      await limits.close({ within: { seconds: 0 } });
      close();
    },
  );

  it.each(impatientClientKinds)(
    "a request before the connection is there passes, and the next ones count in Redis: $name",
    async (kind) => {
      const { client, isConnected, close } = kind.open(server.socket);
      const notices: Notice[] = [];
      const limits = defineLimits(
        { perUser: rate(3, { hours: 1 }) },
        { store: redis(client, { app: newApp() }), log: (notice) => void notices.push(notice) },
      );
      try {
        expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
        while (!isConnected?.()) await setImmediate();
        const taken = [];
        for (let i = 0; i < 4; i++) taken.push((await limits.take({ perUser: "ada" })).ok);
        expect(taken).toEqual([true, true, true, false]);
        // The first one wasn't counted, and the log says so.
        expect(notices.map(({ code }) => code)).toEqual(["STORE_DOWN", "STORE_BACK"]);
      } finally {
        await limits.close({ within: { seconds: 0 } });
        close();
      }
    },
  );
});
