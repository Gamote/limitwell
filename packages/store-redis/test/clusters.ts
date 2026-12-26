import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { type Program, type RedisServer, startServer } from "./servers.ts";

const HOST = "127.0.0.1";
const MAIN_SERVERS = 3;
const SLOTS = 16_384;
/** For a busy computer. What is waited for comes within a second or two. */
const PATIENCE_MS = 50_000;

/** What a cluster client is told: every server that may be there. */
export type ClusterNodes = readonly { readonly host: string; readonly port: number }[];

/** Three servers that share the slots, on this computer alone. With `copies` each has one that can take over. */
export interface RedisCluster {
  readonly nodes: ClusterNodes;
  /** First those that share the slots, then their copies in the same order. */
  readonly servers: readonly ClusterMember[];
  /** Which of the servers has the keys of an app. */
  findOwner(app: string): Promise<ClusterMember>;
  /** Moves the keys of an app to another server: first the one with this in its name, and the others with `finish`. */
  beginMove(app: string, first: string): Promise<{ finish(): Promise<void> }>;
  /** Until the copy of a server has all that was written there. */
  untilCopied(server: ClusterMember): Promise<void>;
  /** Lets the copy of a server take over at once, without asking the others. */
  replace(server: ClusterMember): Promise<void>;
  close(): Promise<void>;
}

export interface ClusterMember {
  readonly id: string;
  readonly port: number;
  readonly server: RedisServer;
  /** For what a test does behind the back of the store. */
  readonly client: Redis;
}

export async function startCluster(
  program: Program,
  { copies = false } = {},
): Promise<RedisCluster> {
  const count = copies ? 2 * MAIN_SERVERS : MAIN_SERVERS;
  const servers = await Promise.all(Array.from({ length: count }, () => startMember(program)));
  const close = async () => {
    for (const { client } of servers) client.disconnect();
    await Promise.all(servers.map(({ server }) => server.close()));
  };
  const main = servers.slice(0, MAIN_SERVERS);
  const followers = servers.slice(MAIN_SERVERS);
  await joinServers(main, followers).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  const findCopy = (server: ClusterMember) => followers[main.indexOf(server)] as ClusterMember;
  // The main servers are those that a test lets die.
  const { client: witness } = servers.at(-1) as ClusterMember;
  const findSlot = async (app: string) => Number(await witness.cluster("KEYSLOT", `{${app}}`));
  const findOwner = async (app: string) => {
    const slot = await findSlot(app);
    const slots = await witness.cluster("SLOTS");
    const id = slots.find(([from, to]) => from <= slot && slot <= to)?.[2]?.[2];
    return servers.find((server) => server.id === id) as ClusterMember;
  };
  return {
    nodes: servers.map(({ port }) => ({ host: HOST, port })),
    servers,
    findOwner,
    beginMove: async (app, firstName) => {
      const from = await findOwner(app);
      const to = main.find((server) => server !== from) as ClusterMember;
      const slot = await findSlot(app);
      await to.client.cluster("SETSLOT", slot, "IMPORTING", from.id);
      await from.client.cluster("SETSLOT", slot, "MIGRATING", to.id);
      const findKeys = () => from.client.cluster("GETKEYSINSLOT", slot, 1000);
      const move = (keys: readonly string[]) =>
        from.client.call("MIGRATE", HOST, to.port, "", 0, 5000, "KEYS", ...keys);
      await move((await findKeys()).filter((key) => key.includes(firstName)));
      const finish = async () => {
        await move(await findKeys());
        // The new one first, so that nobody is sent back.
        for (const server of new Set([to, ...main]))
          await server.client.cluster("SETSLOT", slot, "NODE", to.id);
      };
      return { finish };
    },
    untilCopied: async (server) => {
      const written = await readOffset(server, "master");
      await untilAll(
        [findCopy(server)],
        async (copy) => (await readOffset(copy, "slave")) >= written,
      );
    },
    replace: async (server) => {
      await findCopy(server).client.cluster("FAILOVER", "TAKEOVER");
    },
    close,
  };
}

/** `followers` are the copies of `main`, in the same order. */
async function joinServers(
  main: readonly ClusterMember[],
  followers: readonly ClusterMember[],
): Promise<void> {
  const servers = [...main, ...followers];
  await Promise.all(main.map(({ client }, i) => client.cluster("ADDSLOTS", ...shareOfSlots(i))));
  // Without a number of its own for each, two servers have to agree on who gives way first.
  await Promise.all(servers.map(({ client }, i) => client.cluster("SET-CONFIG-EPOCH", i + 1)));
  const [first, ...others] = servers as [ClusterMember, ...ClusterMember[]];
  await Promise.all(others.map(({ port }) => first.client.cluster("MEET", HOST, port)));
  await untilAll(servers, async ({ client }) => {
    const known = String(await client.cluster("NODES"));
    return servers.every(({ id }) => known.includes(id));
  });
  await Promise.all(
    followers.map(({ client }, i) => client.cluster("REPLICATE", main[i]?.id as string)),
  );
  await untilAll(followers, async ({ client }) =>
    (await client.info("replication")).includes("master_link_status:up"),
  );
  await untilAll(servers, async ({ client }) =>
    (await client.cluster("INFO")).includes("cluster_state:ok"),
  );
}

/** One server of a cluster that knows no other yet. */
async function startMember(program: Program): Promise<ClusterMember> {
  const isMember = ["--cluster-enabled", "yes", ...(await openBusPort(program))];
  // A copy begins at once, and doesn't wait for others that may come.
  const settings = ["--bind", HOST, "--repl-diskless-sync-delay", "0", ...isMember];
  for (;;) {
    // Below those that a system gives out by itself. The servers talk to each other on the port that is 10,000 higher.
    const port = 10_000 + Math.floor(Math.random() * 10_000);
    const server = await startServer(program, [...settings, "--port", String(port)]).catch(isTaken);
    if (server === undefined) continue;
    const client = new Redis(server.socket);
    client.on("error", () => {});
    return { id: await client.cluster("MYID"), port, server, client };
  }
}

/** How much a server has written, or a copy has taken over. */
async function readOffset({ client }: ClusterMember, role: "master" | "slave"): Promise<number> {
  const info = await client.info("replication");
  return Number(new RegExp(`^${role}_repl_offset:(\\d+)`, "m").exec(info)?.[1]);
}

/** Then another port is tried. */
function isTaken(error: unknown): undefined {
  if (!/in use|Failed listening/i.test(String(error))) throw error;
}

const busSettings = new Map<string, Promise<readonly string[]>>();

/** Some versions want to be told that the port between the servers is open. Here nobody else reaches it. */
function openBusPort(program: Program): Promise<readonly string[]> {
  const known = busSettings.get(program.path) ?? askForBusSetting(program);
  busSettings.set(program.path, known);
  return known;
}

async function askForBusSetting(program: Program): Promise<readonly string[]> {
  const setting = "cluster-bus-port-protected-mode";
  const server = await startServer(program);
  const known = (await server.send("CONFIG", "GET", setting)) as readonly unknown[];
  await server.close();
  return known.length > 0 ? [`--${setting}`, "no"] : [];
}

function shareOfSlots(position: number): number[] {
  const from = Math.ceil((position * SLOTS) / MAIN_SERVERS);
  const to = Math.ceil(((position + 1) * SLOTS) / MAIN_SERVERS);
  return Array.from({ length: to - from }, (_, i) => from + i);
}

async function untilAll(
  servers: readonly ClusterMember[],
  isDone: (server: ClusterMember) => Promise<boolean>,
): Promise<void> {
  const until = performance.now() + PATIENCE_MS;
  while (!(await Promise.all(servers.map(isDone))).every(Boolean)) {
    if (performance.now() > until) throw new Error(`Still not true of each server: ${isDone}`);
    await sleep(10);
  }
}
