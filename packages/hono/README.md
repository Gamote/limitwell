# @limitwell/hono

Limit how much each user of your Hono app can do, with [Limitwell](https://github.com/Gamote/limitwell#readme).

```sh
pnpm add limitwell @limitwell/hono hono @hono/node-server
```

It works with Hono 5, and with Hono 4 from 4.8 on, on Node 22.13 or later, [on Bun and on Deno](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/hono.md#bun-and-deno).

```ts
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { Hono } from "hono";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});
const limiter = honoLimiter(limits);

const app = new Hono();
app.use(limiter({ perVisitor: (c) => addressKey(getConnInfo(c).remote.address) }));

app.get("/", (c) => c.text("hello"));

serve({ fetch: app.fetch, port: 3000 });
```

Behind a proxy, `getConnInfo` gives the address of the proxy, and everybody counts as one. [Read the visitor's address](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/hono.md#behind-a-proxy) from the header that your proxy adds, or use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/hono.md).

[Read the documentation](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/hono.md) for single routes, signed-in users, slow work and proxies.
