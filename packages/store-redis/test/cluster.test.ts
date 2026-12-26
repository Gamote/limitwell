import { Cluster, Redis } from "ioredis";
import { concurrency, type Duration, defineLimits, type Notice, rate } from "limitwell";
import { type OpenStores, storeSuite } from "limitwell/store-suite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exactRate, openWork } from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { type RedisClient, redis } from "../src/index.ts";
import {
  type ClusterClientOptions,
  clusterClientKinds,
  type OpenClusterClient,
} from "./clients.ts";
import { type ClusterMember, type RedisCluster, startCluster } from "./clusters.ts";
import { mayNotSkip, moveKeys, newApp, setClockAhead } from "./open-stores.ts";
import { type Program, programs, setUser, USER } from "./servers.ts";

const SIZE = 1000;
const SECOND_MS = 1000;
/** So many checks of a process that come one after the other are remembered in one key. */
const TOGETHER = 128;
/** Longer than any test may take, so that a request which waits for a server that is gone is noticed. */
const NEVER = { minutes: 5 };
/** For a busy computer. What it waits for comes within a second or two. */
const PATIENT = { timeout: 50_000, interval: 10 };

/** The same cluster client of ioredis, with the clock of the servers ahead in every script. */
function moveClockOf(client: Cluster, aheadMs: () => number): RedisClient {
  const call = async (...command: string[]) => {
    const [name = "", ...rest] = setClockAhead(command, aheadMs());
    return client.call(name, ...rest);
  };
  return Object.assign(Object.create(client), { call });
}

describe.each(programs)("on a cluster of $name", (program) => {
  let cluster: RedisCluster;
  beforeAll(async () => {
    cluster = await startCluster(program);
  }, 60_000);
  afterAll(() => cluster?.close());

  /** With one client, since which counts are right doesn't depend on it. `clients.test.ts` has every call with each. */
  describe.concurrent("redis()", () => {
    /** Each process of a test has one of its own. All tests share them, since each has an app of its own. */
    const clients: Cluster[] = [];
    afterAll(() => {
      for (const client of clients) client.disconnect();
    });

    const openStores: OpenStores = async (processes) => {
      const app = newApp();
      const owner = await cluster.findOwner(app);
      let ahead = 0;
      while (clients.length < processes) clients.push(new Cluster([...cluster.nodes]));
      const stores = clients.slice(0, processes).map((client) =>
        redis(
          moveClockOf(client, () => ahead),
          { app },
        ),
      );
      const moveClock = async (ms: number) => {
        ahead += ms;
        await moveKeys(owner.client, app, ms);
      };
      return { stores, moveClock, close: () => {} };
    };
    for (const { name, run } of storeSuite) it(name, () => run(openStores, mayNotSkip));
  });

  it.concurrent("the server whose request has waited longest is next", async () => {
    const app = newApp();
    const clients = [new Cluster([...cluster.nodes]), new Cluster([...cluster.nodes])];
    const [one, other] = clients.map((client) => {
      return new StoreProcess(redis(client, { app }), "test", new TestClock());
    }) as [StoreProcess, StoreProcess];
    const waits = (waitedMs: number) => ({ ...openWork(1), waitedMs });
    const running = await one.check(waits(0));
    // Its turn ends soon after a look, so on a busy computer it may have to look again.
    await vi.waitFor(async () => {
      await other.inspect(waits(5000));
      expect((await one.inspect(waits(0))).left).toBe(0);
      expect((await one.inspect(waits(1000))).lookAgainMs).toBe(500);
    }, PATIENT);
    await one.finish(running);
    await vi.waitFor(async () => {
      await other.inspect(waits(5000));
      expect((await one.inspect(waits(0))).room).toBe(false);
    }, PATIENT);
    expect((await other.check(waits(5000))).admitted).toBe(true);
    for (const client of clients) client.disconnect();
  });

  // One after the other: a server that moves keys stands still until the other one has them.
  it.each(clusterClientKinds)(
    "a limit goes on counting where its data moves, nobody waits meanwhile, and the documented rights are enough: $name",
    async ({ open }) => {
      const name = newApp();
      const user = { ...USER, username: name };
      const more = "+cluster|slots +cluster|info +asking";
      const rights = setUser(name, { username: name, more });
      await Promise.all(cluster.servers.map(({ client }) => client.call("ACL", ...rights)));
      const app = await openApp(open(cluster.nodes, { user }), name);
      await app.ask(3);
      const works = [await app.limits.hold({ open: "ada" })];
      const { finish } = await cluster.beginMove(name, "perUser");
      // The old server knows nothing of this caller, so it sends the client on to the new one.
      works.push(await app.limits.hold({ open: "bob" }));
      expect(app.notices).toEqual([]);
      await app.ask(3);
      expect(app.notices.map(({ code }) => code)).toEqual(["STORE_DOWN"]);
      await finish();
      await app.expectCountsOn(3);
      for (const work of works) if (work.ok) await work.end();
      for (const open of ["ada", "bob"])
        expect((await app.limits.inspect({ open })).open?.left).toBe(SIZE);
      await app.close();
    },
  );

  it.concurrent.each(clusterClientKinds)(
    "the checks that Redis remembers go once they are answered: $name",
    async ({ open }) => {
      const app = newApp();
      const { client, isConnected, close } = open(cluster.nodes);
      await vi.waitUntil(isConnected, PATIENT);
      const process = new StoreProcess(redis(client, { app }), "test", new TestClock());
      for (let i = 0; i < 2 * TOGETHER; i++) await process.check(exactRate(SIZE, HOUR_MS));
      const owner = await cluster.findOwner(app);
      const keys = await owner.client.keys(`{${app}}:1:checks:*`);
      // The first may stay: ioredis connects to a server with the first command for it, and before that nobody can tell
      // over which connection it leaves.
      expect(keys.filter((key) => !key.endsWith(":0"))).toEqual([expect.stringMatching(/:2$/)]);
      close();
    },
  );

  it("a client for one of its servers is told to take the cluster client", async () => {
    const name = newApp();
    const owner = await cluster.findOwner(name);
    const [other] = cluster.servers.filter((server) => server !== owner);
    const client = new Redis(other?.server.socket as string);
    const { limits, notices } = openLimits(client, name);
    expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
    expect(notices.map(({ code }) => code)).toEqual(["STORE_DOWN"]);
    expect(String(notices[0]?.error)).toContain("Pass the client for the whole cluster");
    client.disconnect();
  });
});

/** A cluster for the tests of one `describe`. They can put the clock of the app ahead, which also runs by itself. */
function useCluster(program: Program): () => RedisCluster {
  let cluster: RedisCluster;
  beforeAll(async () => {
    cluster = await startCluster(program, { copies: true });
  }, 60_000);
  afterAll(() => cluster?.close());
  beforeEach(() => void vi.useFakeTimers({ toFake: ["performance"], shouldAdvanceTime: true }));
  afterEach(() => void vi.useRealTimers());
  return () => cluster;
}

/** Every test takes one of the main servers away for good, so each has another one. */
const kindsWithServer = clusterClientKinds.map((kind, position) => ({ ...kind, position }));

/** An app that has asked three times. All of it lies on the server at this position, and its copy has it too. */
async function openAppOn(
  cluster: RedisCluster,
  { open, position }: (typeof kindsWithServer)[number],
  options: ClusterClientOptions = {},
) {
  const owner = cluster.servers[position] as ClusterMember;
  let name = newApp();
  while ((await cluster.findOwner(name)) !== owner) name = newApp();
  const client = open(cluster.nodes, options);
  const app = await openApp(client, name);
  await app.expectCountsOn(0);
  await cluster.untilCopied(owner);
  return { cluster, owner, client, app };
}

describe.each(programs)("when a server of a cluster of $name dies", (program) => {
  const getCluster = useCluster(program);

  it.each(kindsWithServer)(
    "nobody waits, and its copy goes on with the counts: $name",
    async (kind) => {
      const { cluster, owner, client, app } = await openAppOn(getCluster(), kind);
      const underWay = Array.from({ length: 20 }, () => app.ask());
      await owner.server.kill();
      await Promise.all(underWay);
      await vi.waitUntil(() => !client.isConnectedTo(owner.port), PATIENT);
      await app.ask(3);
      expect(app.notices.map(({ code }) => code)).toEqual(["STORE_DOWN"]);
      await cluster.replace(owner);
      await app.expectCountsOn(3);
      expect(app.notices.map(({ code }) => code)).toContain("STORE_BACK");
      await app.close();
    },
  );
});

describe.each(programs)(
  "when an app starts without its server of a cluster of $name",
  (program) => {
    const getCluster = useCluster(program);

    it.each(kindsWithServer)("its copy goes on with the counts: $name", async (kind) => {
      const { cluster, owner, app } = await openAppOn(getCluster(), kind);
      await owner.server.kill();
      // Its first request waits for a first connection, which node-redis goes on trying to get.
      const late = await openApp(kind.open(cluster.nodes), app.name, { seconds: 0.1 });
      await late.ask(3);
      expect(late.notices.at(-1)?.code).toBe("STORE_DOWN");
      await cluster.replace(owner);
      await late.expectCountsOn(3);
      await Promise.all([app.close(), late.close()]);
    });
  },
);

describe.each(programs)(
  "when a server of a cluster of $name leaves its connections open and says nothing",
  (program) => {
    const getCluster = useCluster(program);

    it.each(kindsWithServer)(
      "it goes on with the counts itself once it answers again: $name",
      async (kind) => {
        const { owner, client, app } = await openAppOn(getCluster(), kind, { silenceMs: 100 });
        owner.server.freeze();
        const underWay = app.ask();
        await vi.waitUntil(() => !client.isConnectedTo(owner.port), PATIENT);
        await underWay;
        owner.server.thaw();
        await app.expectCountsOn(3);
        await app.close();
      },
    );

    it.each(kindsWithServer)(
      "its copy goes on with the counts, and nobody waits any more: $name",
      async (kind) => {
        const { cluster, owner, app } = await openAppOn(getCluster(), kind, { silenceMs: 100 });
        owner.server.freeze();
        const underWay = Array.from({ length: 20 }, () => app.ask());
        await cluster.replace(owner);
        await Promise.all(underWay);
        await app.expectCountsOn(3);
        await app.close();
      },
    );
  },
);

function openLimits(client: RedisClient, app: string, deadline: Duration = NEVER) {
  const notices: Notice[] = [];
  const limits = defineLimits(
    { perUser: rate(SIZE, { hours: 1 }), open: concurrency(SIZE) },
    { store: redis(client, { app, deadline }), log: (notice) => void notices.push(notice) },
  );
  return { limits, notices };
}

/** One process of an app, and what its caller "ada" has used. */
async function openApp(
  { client, isConnected, close }: OpenClusterClient,
  name: string,
  deadline?: Duration,
) {
  await vi.waitUntil(isConnected, PATIENT);
  const { limits, notices } = openLimits(client, name, deadline);
  let asked = 0;
  const ask = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      asked++;
      expect((await limits.take({ perUser: "ada" })).ok).toBe(true);
    }
  };
  const readUsed = async () =>
    SIZE - ((await limits.inspect({ perUser: "ada" })).perUser?.left ?? 0);
  /**
   * Asks until Redis counts each request once, on top of what it had before. It takes another try when this process
   * stands still in between, since the client then gives its connection up and a request is counted here.
   */
  const expectCountsOn = async (before: number) => {
    const used = await vi.waitFor(async () => {
      if (vi.isFakeTimers()) vi.advanceTimersByTime(SECOND_MS);
      await ask();
      const first = await readUsed();
      await ask(3);
      expect(await readUsed()).toBe(first + 3);
      return first;
    }, PATIENT);
    expect(used).toBeGreaterThan(before);
    expect(used).toBeLessThanOrEqual(asked);
  };
  return {
    name,
    limits,
    notices,
    ask,
    expectCountsOn,
    close: async () => {
      await limits.close({ within: { seconds: 0 } });
      close();
    },
  };
}
