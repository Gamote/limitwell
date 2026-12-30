# Redis store

Everything in [`@limitwell/store-redis`](https://www.npmjs.com/package/@limitwell/store-redis), by name. [Share counts in Redis](../stores/redis.md) has the setup for each client.

## `redis()`

```js
redis(client, options);
```

Keeps the counts in Redis or Valkey, for all your servers together.

```ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});

const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);
```

| Argument  | Type          | What it is                                                                                |
| --------- | ------------- | ----------------------------------------------------------------------------------------- |
| `client`  | `RedisClient` | A client of ioredis, iovalkey or node-redis, or [a function of your own](#another-client) |
| `options` | object        | See below                                                                                 |

| Option     | Type                               | Default       | What it does                                              |
| ---------- | ---------------------------------- | ------------- | --------------------------------------------------------- |
| `app`      | `string`                           | required      | The name of your app. Every key begins with it, in braces |
| `deadline` | [`Duration`](settings.md#duration) | half a second | The longest that a request waits for an answer            |

Returns a store for [`defineLimits()`](settings.md#definelimits). It never closes your client.

Keep the `deadline` at `{ milliseconds: 250 }` or more. A packet that gets lost on the network is often sent again only after 200 ms, and a request that gives up before that is decided [without Redis](../stores/README.md#when-the-store-is-away).

Pass one client and not a pool, since commands have to arrive in the order in which they were sent.

For Redis Cluster, pass [the cluster client](../stores/redis-cluster.md) of the same three packages.

An `app` has up to 64 letters, digits, `.`, `_` and `-`.

With a `keyPrefix` of ioredis or iovalkey, that prefix stands before the name of your app. The one of node-redis changes nothing here.

## Another client

Pass a function that sends one command and returns the answer:

<!-- ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
const client = new Redis();
export { store };
-->
```ts
const send = ([name = "", ...rest]: string[]) => client.call(name, ...rest);

const store = redis(send, { app: "shop" });
```

For [Sentinel](../stores/redis.md#with-sentinel) with node-redis, the function sends every command to the main Redis:

<!-- ts
import { redis } from "@limitwell/store-redis";
import { createSentinel } from "redis";
const client = createSentinel({ name: "mymaster", sentinelRootNodes: [] });
export { store };
-->
```ts
const send = (command: string[]) => client.sendCommand(false, command);

const store = redis(send, { app: "shop" });
```

With a function, Redis remembers each request for two minutes, in case it is sent twice. That takes about 20 bytes for each. With one of the three clients, Limitwell sees when Redis can forget a request, which is right after the answer.

## Settings of your client

[Share counts in Redis](../stores/redis.md) has the settings that a client needs. These others change how Limitwell counts:

| Setting                      | Client                            | What it does to your counts                                                                                                                                                               |
| ---------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commandTimeout`             | ioredis, iovalkey                 | Make it longer than the [`deadline`](#redis), or a request that was refused can stay counted                                                                                              |
| `timeout`                    | node-redis, with `rejectInFlight` | The same                                                                                                                                                                                  |
| `maxRetriesPerRequest: null` | [ioredis][reconnect], iovalkey    | A request can count twice if the connection broke while it was on its way, and Redis was away for two minutes. Behind a proxy that takes connections meanwhile, the default does this too |
| `enableOfflineQueue: false`  | ioredis, iovalkey                 | Each server counts the first requests alone, until the client is connected                                                                                                                |

[reconnect]: https://github.com/redis/ioredis#auto-reconnect

With `enableOfflineQueue: false`, connect before your app takes requests:

```ts
import { Redis } from "ioredis";

const client = new Redis({ enableOfflineQueue: false, lazyConnect: true, socketTimeout: 15_000 });
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));
await client.connect();
```

If Redis can't be reached at that moment, the last line throws, and your app doesn't start.

`socketTimeout` also concerns the commands of your own app on the same client. When Redis says nothing for that long, ioredis and iovalkey connect again and send them once more, so an `INCR` of yours can count twice. A shorter time makes that likelier. Limitwell counts each of its requests once, except in the case in the table above.

## Rights in Redis

If your Redis has [users with limited rights](https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/), these are enough for an app called `shop`:

```text
ACL SETUSER limits on >a-long-password resetkeys ~{shop}:* -@all +eval +evalsha +time +get +set +del +pexpire +hget +hset +zadd +zrem +zcard +zscore +zrangebyscore +zrevrangebyscore +zremrangebyscore +info +ping
```

`info` is for the warning about [dropped keys](notices.md#store-forgets). `ping` is only for the `pingInterval` of [node-redis](../stores/redis.md#with-node-redis). If your client has a `keyPrefix`, it stands before the brace here too, as in `~prefix:{shop}:*`.

Then [save the user](https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/#use-an-external-acl-file), or it's gone when Redis restarts.

A new version of Limitwell can need another command. Your log then says [`STORE_DOWN`](notices.md#store-down) with the error of Redis, so look there after an update.

For a cluster, add `+cluster|slots +cluster|info +asking`. Its client finds the servers with the first two and needs the third while slots move. Without that one, ioredis can end your app at that moment.

## What is stored in Redis

Each caller has a few keys for each limit, and they [go away by themselves](guarantees.md#what-is-kept-about-a-caller). Callers are stored as a hash, so you see no IDs or addresses. That isn't a secret, though: whoever can read your Redis can try out every address and compare. Beside the hash of a quota with [`begins`](../limits/quota.md#begin-on-a-day-of-each-customer) stands the day on which it begins, such as `31`.

While requests of a caller wait at a `concurrency` limit, Redis writes several times a second for each such caller, and your replicas get these writes too.

What the keys hold can change with a new version of Limitwell. Every count then begins anew, and for as long as both versions run, each counts for itself.
