# @limitwell/express

Limit how much each user of your Express app can do, with [Limitwell](https://github.com/Gamote/limitwell#readme).

```sh
pnpm add limitwell @limitwell/express express
```

It works with Express 5, and with Express 4 from 4.17 on, on Node 22.13 or later. With TypeScript, add `@types/express` too.

```ts
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});
const limiter = expressLimiter(limits);

const app = express();
app.use(limiter({ perVisitor: (req) => addressKey(req.ip) }));

app.get("/", (req, res) => {
  res.send("hello");
});

app.listen(3000);
```

Behind a proxy, `req.ip` is only right if Express [knows that proxy](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/express.md#behind-a-proxy). For a more reliable address, use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/express.md).

[Read the documentation](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/express.md) for single routes, signed-in users, slow work and proxies.
