# @limitwell/fastify

Limit how much each user of your Fastify app can do, with [Limitwell](https://github.com/Gamote/limitwell#readme).

```sh
pnpm add limitwell @limitwell/fastify fastify
```

```ts
import { fastifyLimits, ip } from "@limitwell/fastify";
import Fastify from "fastify";
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

const app = Fastify();
const protect = fastifyLimits(limits);
await app.register(protect, { perVisitor: ip });

app.get("/", () => "hello");

await app.listen({ port: 3000 });
```

[Read the documentation](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/fastify.md) for single routes, signed-in users, slow work and proxies.
