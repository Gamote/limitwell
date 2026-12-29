# @limitwell/nextjs

Limit how much each user of your Next.js app can do, with [Limitwell](https://github.com/Gamote/limitwell#readme).

```sh
pnpm add limitwell @limitwell/nextjs @limitwell/store-redis ioredis
```

It works with the App Router of Next.js 16, on Node 22.13 or later and not in the Edge runtime. Put your limits into one file:

```ts
// lib/limits.ts
import { nextLimiter } from "@limitwell/nextjs";
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { addressKey, defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

const limits = defineLimits(
  { perVisitor: rate(100, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);

export const limiter = nextLimiter(limits);

/** The visitor's address, as your proxy saw it. */
export const byAddress = ({ headers }: Request) =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "");
```

Then put the limiter around a route:

```ts
// app/api/things/route.ts
import { byAddress, limiter } from "@/lib/limits";

export const GET = limiter({ perVisitor: byAddress }, async () => {
  return Response.json(["a thing"]);
});
```

This works on Vercel, and behind a proxy that writes `X-Forwarded-For`. Without one, visitors can choose their address. [Read which header to trust](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/nextjs.md#behind-a-proxy), or use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nextjs.md).

[Read the documentation](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/nextjs.md) for many routes at once, signed-in users, slow work, streams and logins.
