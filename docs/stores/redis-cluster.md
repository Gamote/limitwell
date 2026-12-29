# Share counts in a Redis Cluster

One Redis or Valkey is the usual way, and [Share counts in Redis](redis.md) shows it. If yours is a cluster already, all your servers can count together there too.

One server of the cluster keeps all counts of an app, so more servers don't make its limits faster. If one isn't enough for you, give each [set of limits](redis.md#several-sets-of-limits) an `app` of its own, such as `shop-web` and `shop-jobs`. [`CLUSTER KEYSLOT {shop-web}`](https://redis.io/docs/latest/commands/cluster-keyslot/) tells you the slot of each, and [`CLUSTER SLOTS`](https://redis.io/docs/latest/commands/cluster-slots/) which server has it.

Give Limitwell a cluster client of its own. It is set up so that a command fails at once when its server is gone. That way nobody waits for Limitwell, but the commands of your app are better tried again.

```sh
pnpm add limitwell @limitwell/store-redis ioredis
```

```ts
import { redis } from "@limitwell/store-redis";
import { Cluster } from "ioredis";
import { defineLimits, rate } from "limitwell";

const nodes = [
  { host: "redis-1", port: 6379 },
  { host: "redis-2", port: 6379 },
];
const client = new Cluster(nodes, {
  retryDelayOnFailover: 0,
  retryDelayOnClusterDown: 0,
  retryDelayOnTryAgain: 0,
  redisOptions: { socketTimeout: 3000 },
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);
```

With `socketTimeout`, the client gives up a server that hasn't answered for three seconds. Without it, it can take 15 minutes or more until the client notices that a server has vanished. Without the other three, requests can wait for half a second while the cluster changes.

If your Redis wants a user, a password or TLS, write them into `redisOptions` too. What stands beside an address isn't used for the servers that the client finds by itself. iovalkey has the same settings.

## With node-redis

Pass the client to `redis()` as above:

```sh
pnpm add limitwell @limitwell/store-redis redis
```

```ts
import { createCluster } from "redis";

const client = createCluster({
  rootNodes: [{ url: "redis://redis-1:6379" }, { url: "redis://redis-2:6379" }],
  minimizeConnections: true,
  defaults: {
    pingInterval: 1000,
    socket: { socketTimeout: 3000, reconnectStrategy: 1000 },
  },
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));
await client.connect();
```

Without `minimizeConnections`, your app can't start while a server is missing that no replica has replaced. Without `pingInterval` and `socketTimeout`, it can take 15 minutes or more here too until the client notices that a server has vanished. Without `reconnectStrategy`, the client never connects again to a server that has said nothing for three seconds, also when that server is fine again. A user, a password or TLS belongs under `defaults` as well.

This client tries `connect()` only once. If no server answers, the last line throws, and your app doesn't start.

Each [set of limits](redis.md#several-sets-of-limits) needs a node-redis client of its own, as with one Redis.

## When a server dies

When the Redis server with your counts dies, each server of your app counts alone until a replica has taken over, and a few seconds longer, or up to fifteen if your app gets only one request every few seconds. If the server vanishes without closing its connections, add up to ten seconds.

## When you move slots

If you move slots to another server, move them as a whole, with [`CLUSTER MIGRATION`](https://redis.io/docs/latest/commands/cluster-migration/) in Redis or [`CLUSTER MIGRATESLOTS`](https://valkey.io/commands/cluster-migrateslots/) in Valkey. Your limits go on counting then. While slots move key by key, each of your servers counts alone.

## Go further

- [Set up Redis](redis.md#set-up-redis) so that it keeps your counts, on each server of the cluster
- [What works](redis.md#what-works) lists the versions and the clients
- [See which rights the store needs](../reference/redis.md#rights-in-redis) on a cluster, and [what it keeps there](../reference/redis.md#what-is-stored-in-redis)
