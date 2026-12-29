# Express

```sh
pnpm add limitwell @limitwell/express express
```

The package works with Express 5, and with Express 4 from 4.17 on. With TypeScript, add `@types/express` too.

It gives you a limiter, which makes middleware. Put that above your routes:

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

Each address gets 100 requests in any minute. After that, the limiter answers with status 429, and the header `Retry-After` says when to come back.

Behind a proxy, `req.ip` is only right if Express [knows that proxy](#behind-a-proxy). For a more reliable address, use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/express.md).

## Signed-in users

Your own login code finds the user, here as `req.user`. Put the limits below it. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

```ts
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate, skip } from "limitwell";

// only for TypeScript, which has to know what your login code sets
declare global {
  namespace Express {
    interface Request {
      user?: { id: string; plan: "free" | "paid" };
    }
  }
}

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});
const limiter = expressLimiter(limits);

const app = express();

// your login code, which sets req.user

app.use(
  limiter({
    perUser: (req) => (req.user ? req.user.id : skip),
    perVisitor: (req) => (req.user ? skip : addressKey(req.ip)),
  }),
);
```

`skip` means that the limit isn't for this request. On a route that is only for signed-in users, write `req.user?.id ?? addressKey(req.ip)` instead, so that it stays limited if your login code is ever missing there.

With [a number for each plan](../guides/offer-plans.md), one limit is enough. Visitors are a plan too:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";
const app = express();
-->
```ts
const limits = defineLimits({
  perCaller: rate({ visitor: 300, free: 60, paid: 1_000 }, { minutes: 1 }),
});
const limiter = expressLimiter(limits);

app.use(limiter({ perCaller: (req) => req.user ?? { id: addressKey(req.ip), plan: "visitor" } }));
```

## One route

Name a limit at the route, and it holds there alone:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import express, { type Request, type RequestHandler } from "express";
import { addressKey, defineLimits, rate } from "limitwell";
const app = express();
const makeLimiter = () => expressLimiter(limits);
declare const limiter: ReturnType<typeof makeLimiter>;
declare const sendInvite: RequestHandler;
-->
```ts
const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
  invites: rate(20, { hours: 1 }),
});

const byAddress = (req: Request) => addressKey(req.ip);

app.get("/health", (req, res) => res.send("ok")); // above the limits, so it has none

app.use(limiter({ perVisitor: byAddress }));
app.post("/invite", limiter({ invites: byAddress }), sendInvite);
```

For a part of your app, put the limits into its router, with `router.use(limiter({ … }))`.

If a request meets the same limit twice, such as once for the app and once at the route, it counts once.

## Slow work

`concurrency` limits how much runs at the same time. The place is free again when your answer is out. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import express, { type Request } from "express";
import { addressKey } from "limitwell";
const app = express();
const makeLimiter = () => expressLimiter(limits);
const byAddress = (req: Request) => addressKey(req.ip);
declare const limiter: ReturnType<typeof makeLimiter>;
declare function makeExport(signal: AbortSignal | undefined): Promise<string>;
-->
```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

app.get("/export", limiter({ exports: byAddress }), async (req, res, next) => {
  try {
    res.send(await makeExport(limiter.held(req)?.signal));
  } catch (error) {
    if (res.destroyed)
      res.end(); // a caller who leaves isn't an error
    else next(error);
  }
});
```

The signal stops the work when the caller leaves. Then end the answer all the same, as above, or the place stays taken for 30 seconds.

Express doesn't tell anyone when a route has ended, only when its answer is out. If a route answers first and goes on working, its place is free too early. Count such work by itself, with [`limits.run()`](../reference/calls.md#limitsrun).

A request that [waits](../limits/waiting.md) at its route keeps the places that it got further up in your app. So if one limit on slow work waits, name all of them in one call of `limiter`.

## Downloads

`res.sendFile` and `res.download` keep the place until the file is through. Send a stream of your own with [`pipeline`](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-callback):

<!-- ts
import type { Readable } from "node:stream";
import { expressLimiter } from "@limitwell/express";
import express, { type Request } from "express";
import { addressKey, concurrency, defineLimits } from "limitwell";
const app = express();
const limiter = expressLimiter(defineLimits({ exports: concurrency(2) }));
const byAddress = (req: Request) => addressKey(req.ip);
declare function readRows(): Readable;
-->
```ts
import { pipeline } from "node:stream";

app.get("/rows", limiter({ exports: byAddress }), (req, res) => {
  pipeline(readRows(), res, () => {}); // also closes the stream when the caller leaves
});
```

If your route waits for something before that, look first whether the caller is still there: `if (res.destroyed) return res.end();`.

If you write the stream yourself, make it with [`Readable.from`](https://nodejs.org/api/stream.html#streamreadablefromiterable-options). With `readRows().pipe(res)`, or a stream that other code writes into, nobody can see that the work has stopped. Then the place stays taken for 30 seconds after the caller has left.

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in your route:

<!-- ts
import express from "express";
const app = express();
type Answer = { ok: true; value: boolean } | { ok: false };
declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->
```ts
app.post("/login", express.json(), async (req, res) => {
  const { email, password }: { email?: unknown; password?: unknown } = req.body ?? {};
  if (!email || !password || typeof email !== "string" || typeof password !== "string") {
    res.status(400).json({ message: "Send an email and a password" });
    return;
  }

  const answer = await signIn(req.ip ?? "", email, password);
  if (!answer.ok) res.status(429).json({ message: "Too many attempts" });
  else if (!answer.value) res.status(401).json({ message: "Wrong email or password" });
  else res.json({ welcome: true });
});
```

On Express 4, an error in an `async` route ends your app. Catch it there, and pass it to `next`.

For other attempts, such as codes from a text message, the limiter can count the ones that your route refuses. [`failed`](../reference/express.md#failed) says which they are.

## Behind a proxy

Tell Express [which proxy to trust](https://expressjs.com/en/guide/behind-proxies/), or all visitors share one count:

<!-- ts
import express from "express";
const app = express();
-->
```ts
app.set("trust proxy", "10.0.0.5"); // the address of your proxy
```

If the proxy runs on the same machine, write `"loopback"`. nginx passes on whatever a visitor sends, [unless you add a line](../guides/identify-callers.md#ip-addresses).

With `true`, visitors can make up their address, unless [your host replaces the header](../reference/notices.md#framework-trusts-every-proxy). A number does the same as soon as someone reaches your app around the proxy. Behind a CDN or several proxies, [Hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right one.

## A caller from the body

Put the limit below `express.json()`, and its function can read the body:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import express, { type RequestHandler } from "express";
import { defineLimits, rate } from "limitwell";
const app = express();
const limiter = expressLimiter(defineLimits({ perInbox: rate(3, { hours: 1 }) }));
declare const sendResetMail: RequestHandler;
-->
```ts
const perInbox = limiter({
  perInbox: (req) => String(req.body?.email).trim().toLowerCase(),
});

app.post("/reset-password", express.json(), perInbox, sendResetMail);
```

## The order of your lines

Express goes through your app from top to bottom. Keep this order:

1. `cors()`, so that a refusal has the CORS headers too
2. The code that finds the user
3. Your limits for all routes
4. `express.json()`, so that Express doesn't read the body of a refused request
5. Your routes, with their own limits

A limit on slow work or on failed attempts belongs at the route, below `express.json()`. Above it, someone who sends a body very slowly keeps a place for all that time.

## Go further

- [See all options](../reference/express.md#expresslimiter), such as [your own answer](../reference/express.md#refuse) to a refused caller
- [Switch to Limitwell](../guides/switch-to-limitwell.md#1-write-your-limits) from `express-rate-limit`
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
