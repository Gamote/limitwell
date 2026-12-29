# Share counts in Redis

With Redis or Valkey, all your servers count together. A caller who gets 100 requests a minute gets 100, whichever server answers.

```sh
pnpm add limitwell @limitwell/store-redis ioredis
```

```ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);
```

Every key begins with the name of your `app` in braces, such as `{shop}:`, so several apps can share one Redis. Give your test system another name.

Keep the `error` listener. Without one, ioredis writes the error with its stack trace at every attempt to connect.

Keep `socketTimeout` too. A server can vanish and leave its connections open, as when its machine fails. The client then connects again after 15 seconds. Without it, each of your servers counts alone until the system gives the old connection up, which takes [15 minutes or more on Linux](https://www.kernel.org/doc/html/latest/networking/ip-sysctl.html). iovalkey takes the same settings.

Your app starts even if it can't reach Redis, and each server counts alone meanwhile. So look for [`STORE_DOWN`](../reference/notices.md#store-down) in your log after the first release.

Update `limitwell` and `@limitwell/store-redis` together.

## With node-redis

```sh
pnpm add limitwell @limitwell/store-redis redis
```

```ts
import { redis } from "@limitwell/store-redis";
import { defineLimits, rate } from "limitwell";
import { createClient } from "redis";

const client = createClient({
  url: process.env.REDIS_URL ?? "redis://localhost:6379",
  pingInterval: 1000,
  socket: { socketTimeout: 3000, reconnectStrategy: 1000 },
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));
await client.connect();

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);
```

Keep the `error` listener. Without one, [node-redis ends your process](https://github.com/redis/node-redis#events) when the connection breaks.

Keep `pingInterval`, `socketTimeout` and `reconnectStrategy` together. With all three, the client notices that its server has vanished, and connects again. Until then each of your servers counts alone, for about six seconds, or up to twenty if your app gets only one request every few seconds. With `socketTimeout` alone, the client stops for good after three quiet seconds.

Give Limitwell this client for itself, and each [set of limits](#several-sets-of-limits) one of its own. Every command starts the three seconds anew, so the commands of your app could keep a silent server from being noticed.

On serverless, use ioredis or iovalkey. A function stands still between two requests, and node-redis takes that for a silent server, so many requests count alone.

With `await`, your app starts only once Redis answers. Write `client.connect()` without it if the app should start anyway.

## With Sentinel

With [Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/), a replica takes over when your Redis fails. Create the client of ioredis like this, and leave the rest as above:

```ts
import { Redis } from "ioredis";

const client = new Redis({
  sentinels: [
    { host: "sentinel-1", port: 26379 },
    { host: "sentinel-2", port: 26379 },
  ],
  name: "mymaster",
  failoverDetector: true,
  sentinelCommandTimeout: 1000,
  connectTimeout: 1000,
  socketTimeout: 15_000,
});
```

Keep `failoverDetector`. Without it, the client stays with the old Redis for about ten seconds after a planned takeover, and what it counts there is lost.

Keep `sentinelCommandTimeout`. Without it, one Sentinel that takes connections and doesn't answer keeps your client from Redis for as long as it is silent.

Keep `connectTimeout` too. When a machine fails, the client then gives its address up after one second and not after ten. If it takes longer than that to connect to your Redis, choose more.

Use ioredis 6.1 or later for this. Older versions work too, but they write an error each minute while a Sentinel is gone, and a script goes on after `client.quit()`. End it with `client.disconnect()` there.

What a takeover does to your counts is [among the guarantees](../reference/guarantees.md#while-the-store-is-away).

## What works

|          | Works                                                                                                               | Doesn't work          |
| -------- | ------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Server   | Redis 6.2 or later, Valkey 7.2 or later, each also [as a cluster](redis-cluster.md)                                 | Older versions        |
| Client   | ioredis from 5.4.2, iovalkey from 0.2.2, node-redis from 5.10, or [any other](../reference/redis.md#another-client) | A pool of clients     |
| Sentinel | [With ioredis](#with-sentinel), or with node-redis [through a function](../reference/redis.md#another-client)       | node-redis without it |

You can share a client of ioredis or iovalkey with the rest of your app. Questions that belong to the same moment travel to Redis together, and what your app sends at that moment goes with them, in the same order.

Use another client to wait for jobs. A command such as `BLPOP` holds up everything that comes after it, and Limitwell counts alone meanwhile. If a wait can last as long as your `socketTimeout`, create a new client without that setting. `duplicate()` would copy it.

If you change other settings of your client, look at [what each of them does to your counts](../reference/redis.md#settings-of-your-client).

## Set up Redis

Two settings keep your counts safe:

```text
maxmemory-policy noeviction
appendonly yes
```

[`noeviction`](https://redis.io/docs/latest/develop/reference/eviction/) stops Redis from dropping counts when its memory is full. A Redis that you use as a cache usually does drop them, so give your limits one of their own.

If one Redis has to do both, set `allkeys-lru`, which drops what nobody has used for the longest time. Never set a policy that begins with `volatile-`. Those drop only keys that end by themselves, and all of your limits do. With any policy but `noeviction`, your log says [`STORE_FORGETS`](../reference/notices.md#store-forgets) after the first request, since counts can be dropped. When one was, it says so only for the place of work or of an attempt that still runs.

[`appendonly`](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/) keeps the counts through a restart. Quotas and long blocks need it, and a limit of a minute can do without. If your Redis has data already, [switch it on while Redis runs](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/#how-i-can-switch-to-aof-if-im-currently-using-dumprdb-snapshots). With a new configuration file and a restart you can lose that data.

At a limit of 100 a minute, a caller takes 150 to 500 bytes, the more the more requests they send. So 100,000 callers at the same time need 50 MB at most, or 400 MB with [a function as the client](../reference/redis.md#another-client). Counts [go away by themselves](../reference/guarantees.md#what-is-kept-about-a-caller). If your Redis is full all the same, it refuses to write, your log says [`STORE_DOWN`](../reference/notices.md#store-down), and each server counts alone.

## Several sets of limits

If you call `defineLimits` more than once, give each set a `name`, or they count together. If two sets with the same name use one client, your app doesn't start, and the error says why. If each has a client of its own, Limitwell can't notice it.

With node-redis, give each set [a client](#with-node-redis) and a `redis()` of its own. With ioredis and iovalkey, they can share one:

<!-- ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { concurrency, defineLimits, rate } from "limitwell";
export { jobs, web };
const client = new Redis();
-->
```ts
const store = redis(client, { app: "shop" });

const web = defineLimits({ perUser: rate(100, { minutes: 1 }) }, { name: "web", store });
const jobs = defineLimits({ perUser: concurrency(2) }, { name: "jobs", store });
```

## Go further

- [When Redis is away](README.md#when-the-store-is-away), your app keeps answering
- [Share counts in a Redis Cluster](redis-cluster.md), if yours is one
- [See which rights the store needs](../reference/redis.md#rights-in-redis), and [what it keeps in Redis](../reference/redis.md#what-is-stored-in-redis)
