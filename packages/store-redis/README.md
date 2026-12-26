# @limitwell/store-redis

Keeps the counts of [Limitwell](https://github.com/Gamote/limitwell#readme) in Redis or Valkey, for all your servers together.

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

[Share counts in Redis](https://github.com/Gamote/limitwell/blob/main/docs/stores/redis.md) has the setup for node-redis and iovalkey, and how to set up Redis itself. [The reference](https://github.com/Gamote/limitwell/blob/main/docs/reference/redis.md#redis) lists all options.
