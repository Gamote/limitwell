import { Cluster, Redis } from "ioredis";
import { Valkey, Cluster as ValkeyCluster } from "iovalkey";
import { createClient, createCluster } from "redis";
import type { RedisClient } from "../src/index.ts";
import type { ClusterNodes } from "./clusters.ts";
import type { USER } from "./servers.ts";

export interface OpenClient {
  readonly client: RedisClient;
  /** Absent for a function, which can't tell. */
  readonly isConnected?: () => boolean;
  close(): void;
}

export interface ClientKind {
  readonly name: string;
  /** Doesn't wait for the connection, as most apps don't. */
  readonly open: (socket: string) => OpenClient;
}

/** Every client as an app has it that sets nothing. */
export const clientKinds: readonly ClientKind[] = [
  { name: "ioredis", open: (socket) => openIoredis(new Redis(socket)) },
  { name: "iovalkey", open: (socket) => openIoredis(new Valkey(socket)) },
  { name: "node-redis", open: (socket) => openNodeRedis(socket) },
  {
    name: "a function",
    open: (socket) => {
      const own = new Redis(socket);
      const { close } = openIoredis(own);
      return { client: ([name = "", ...values]) => own.call(name, ...values), close };
    },
  },
];

const keyPrefix = "prefix:";

/** Each with what then stands before our keys. node-redis puts it only into commands that it has a method for. */
export const prefixingClientKinds = [
  {
    name: "ioredis with a prefix for keys",
    before: keyPrefix,
    open: (socket: string) => openIoredis(new Redis(socket, { keyPrefix })),
  },
  {
    name: "iovalkey with a prefix for keys",
    before: keyPrefix,
    open: (socket: string) => openIoredis(new Valkey(socket, { keyPrefix })),
  },
  {
    name: "node-redis with a prefix for keys",
    before: "",
    open: (socket: string) => openNodeRedis(socket, { keyPrefix }),
  },
];

/** Settings that change what a client sends, or how it hands on an answer. */
export const unusualClientKinds: readonly ClientKind[] = [
  ...prefixingClientKinds,
  {
    name: "ioredis that answers numbers as text",
    open: (socket) => openIoredis(new Redis(socket, { stringNumbers: true })),
  },
  {
    name: "ioredis that sends commands together",
    open: (socket) => openIoredis(new Redis(socket, { enableAutoPipelining: true })),
  },
  {
    name: "ioredis with RESP 2",
    open: (socket) => openIoredis(new Redis(socket, { protocol: 2 })),
  },
  {
    name: "ioredis that hands on every kind of answer of RESP 3",
    open: (socket) => openIoredis(new Redis(socket, { protocol: 3, replyMapping: "resp3" })),
  },
  { name: "node-redis with RESP 2", open: (socket) => openNodeRedis(socket, { RESP: 2 }) },
];

/** Each as the documentation has it for one server, so that it notices one that vanishes. */
export const documentedClientKinds = [
  {
    name: "ioredis",
    sendsAgain: true,
    open: (socket: string) => openIoredis(new Redis(socket, { socketTimeout: 15_000 })),
  },
  {
    name: "iovalkey",
    sendsAgain: true,
    open: (socket: string) => openIoredis(new Valkey(socket, { socketTimeout: 15_000 })),
  },
  {
    name: "node-redis",
    sendsAgain: false,
    open: (socket: string) => openNodeRedis(socket, noticesSilence(3000)),
  },
];

export interface OpenClusterClient extends OpenClient {
  readonly isConnected: () => boolean;
  /** Whether it has a connection to the server on this port. */
  readonly isConnectedTo: (port: number) => boolean;
}

export interface ClusterClientOptions {
  readonly user?: typeof USER;
  /** For so long a server may say nothing. As in the documentation, unless a test says something else. */
  readonly silenceMs?: number;
}

/** So nobody waits for a server that is gone, and one that vanishes is noticed. They are those of the documentation. */
const readIoredisOptions = ({ user, silenceMs = 3000 }: ClusterClientOptions) => ({
  retryDelayOnFailover: 0,
  retryDelayOnClusterDown: 0,
  retryDelayOnTryAgain: 0,
  redisOptions: { socketTimeout: silenceMs, ...user },
});

export const clusterClientKinds = [
  {
    name: "ioredis",
    open: (nodes: ClusterNodes, options: ClusterClientOptions = {}) =>
      openIoredisCluster(new Cluster([...nodes], readIoredisOptions(options))),
  },
  {
    name: "iovalkey",
    open: (nodes: ClusterNodes, options: ClusterClientOptions = {}) =>
      openIoredisCluster(new ValkeyCluster([...nodes], readIoredisOptions(options))),
  },
  { name: "node-redis", open: openNodeRedisCluster },
];

function openIoredisCluster(client: Cluster | ValkeyCluster): OpenClusterClient {
  client.on("error", () => {});
  return {
    client,
    isConnected: () => client.status === "ready",
    isConnectedTo: (port) =>
      client.nodes().some(({ options, status }) => options.port === port && status === "ready"),
    close: () => client.disconnect(),
  };
}

function openNodeRedisCluster(
  nodes: ClusterNodes,
  { user, silenceMs = 3000 }: ClusterClientOptions = {},
): OpenClusterClient {
  const client = createCluster({
    rootNodes: nodes.map((socket) => ({ socket })),
    minimizeConnections: true,
    defaults: { ...noticesSilence(silenceMs), ...user },
  });
  client.on("error", () => {});
  client.connect().catch(() => {});
  return {
    client,
    isConnected: () => client.isReady,
    isConnectedTo: (port) =>
      client.masters.some((node) => node.port === port && node.client?.isReady === true),
    close: () => client.destroy(),
  };
}

function openIoredis(client: Redis | Valkey): OpenClient {
  // Without a listener they write every failed connection to the console.
  client.on("error", () => {});
  return {
    client,
    isConnected: () => client.status === "ready",
    close: () => client.disconnect(),
  };
}

/** Each with what it says when the password is wrong. */
export const clientKindsWithPassword = [
  {
    name: "ioredis",
    says: "WRONGPASS",
    open: (socket: string, password: string) => openIoredis(new Redis(socket, { password })),
  },
  {
    name: "iovalkey",
    says: "WRONGPASS",
    open: (socket: string, password: string) => openIoredis(new Valkey(socket, { password })),
  },
  {
    name: "node-redis",
    // It sends the first requests together with the login, and they fail in several ways.
    says: "StoreDownError",
    open: (socket: string, password: string) => openNodeRedis(socket, { password }),
  },
];

/** They keep no command until they are connected. */
export const impatientClientKinds: readonly ClientKind[] = [
  {
    name: "ioredis",
    open: (socket) => openIoredis(new Redis(socket, { enableOfflineQueue: false })),
  },
  { name: "node-redis", open: (socket) => openNodeRedis(socket, { disableOfflineQueue: true }) },
];

/** What node-redis needs to give up a server that says nothing for so long. The three only work together. */
const noticesSilence = (silenceMs: number) => ({
  pingInterval: silenceMs / 3,
  socket: { socketTimeout: silenceMs, reconnectStrategy: silenceMs / 3 },
});

interface NodeRedisOptions {
  readonly keyPrefix?: string;
  readonly RESP?: 2 | 3;
  readonly disableOfflineQueue?: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly pingInterval?: number;
  readonly socket?: { readonly socketTimeout: number; readonly reconnectStrategy: number };
}

function openNodeRedis(path: string, options: NodeRedisOptions = {}): OpenClient {
  const socket = { ...options.socket, path, tls: false } as const;
  const client = createClient({ RESP: 3, ...options, socket });
  client.on("error", () => {});
  client.connect().catch(() => {});
  return { client, isConnected: () => client.isReady, close: () => client.destroy() };
}
