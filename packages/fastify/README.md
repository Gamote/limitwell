# @limitwell/fastify

Limit how much each user of your Fastify app can do, with [Limitwell](https://github.com/Gamote/limitwell#readme).

```sh
pnpm add limitwell @limitwell/fastify fastify
```

```ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

const app = Fastify();
const limiter = fastifyLimiter(limits);
await app.register(limiter, { perVisitor: (request) => addressKey(request.ip) });

app.get("/", () => "hello");

await app.listen({ port: 3000 });
```

Behind a proxy, `request.ip` is only right if Fastify [knows that proxy](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/fastify.md#behind-a-proxy). For a more reliable address, use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/fastify.md).

[Read the documentation](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/fastify.md) for single routes, signed-in users, slow work and proxies.
