# Koa

```sh
pnpm add limitwell koa
```

Check the limit in a middleware, above your routes:

```ts
import Koa from "koa";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

const app = new Koa();

app.use(async (ctx, next) => {
  const answer = await limits.take({ perVisitor: addressKey(ctx.ip) });
  if (answer.ok) return next();
  ctx.set("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
  ctx.status = 429;
  ctx.body = { message: "Too many requests" };
});

app.use((ctx) => {
  ctx.body = "hello";
});

app.listen(3000);
```

Each address gets 100 requests in any minute. [`addressKey`](../guides/identify-callers.md#users-and-visitors) turns the address into a caller, so that a visitor with many IPv6 addresses counts once.

Keep the middleware above your body parser, so that Koa doesn't read the body of a refused request.

## Signed-in users

Your own login code finds the user, here as `ctx.state.user`. Put the limits below it. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

```ts
import Koa from "koa";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

const app = new Koa();

// your login code, which sets ctx.state.user

app.use(async (ctx, next) => {
  const { user } = ctx.state;
  const answer = await limits.take(
    user ? { perUser: user.id } : { perVisitor: addressKey(ctx.ip) },
  );
  if (answer.ok) return next();
  ctx.set("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
  ctx.status = 429;
  ctx.body = { message: "Too many requests" };
});
```

## One route

With [`@koa/router`](https://github.com/koajs/router), put a middleware on the route instead of the app:

<!-- ts
import Router from "@koa/router";
import type { Middleware } from "koa";
import { addressKey, defineLimits, rate } from "limitwell";
const router = new Router();
declare const sendInvite: Middleware;
-->
```ts
const limits = defineLimits({
  invites: rate(20, { hours: 1 }),
});

const limitInvites: Middleware = async (ctx, next) => {
  const answer = await limits.take({ invites: addressKey(ctx.ip) });
  if (answer.ok) return next();
  ctx.status = 429;
  ctx.body = { message: "Too many invites" };
};

router.post("/invite", limitInvites, sendInvite);
```

Send `Retry-After` here too, as in the first example. A route that you declare above the middleware, such as a health check, isn't limited.

## Slow work

`concurrency` limits how much runs at the same time. Wrap the work in `run`, and its place is free again when the work ends. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import Router from "@koa/router";
const router = new Router();
declare function makeExport(): Promise<string>;
-->
```ts
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

router.get("/export", async (ctx) => {
  const answer = await limits.run({ exports: addressKey(ctx.ip) }, () => makeExport());
  if (!answer.ok) ctx.status = 429;
  ctx.body = answer.ok ? answer.value : { message: "Your last exports are still running" };
});
```

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in your route:

<!-- ts
import Router from "@koa/router";
const router = new Router();
type Answer = { ok: true; value: boolean } | { ok: false };
declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->
```ts
import { bodyParser } from "@koa/bodyparser";

router.post("/login", bodyParser(), async (ctx) => {
  const { email, password }: { email?: unknown; password?: unknown } = ctx.request.body ?? {};
  if (!email || !password || typeof email !== "string" || typeof password !== "string") {
    return ctx.throw(400, "Send an email and a password");
  }

  const answer = await signIn(ctx.ip, email, password);
  if (!answer.ok) ctx.throw(429, "Too many attempts");
  else if (!answer.value) ctx.throw(401, "Wrong email or password");
  else ctx.body = { welcome: true };
});
```

## Behind a proxy

Tell Koa [how many proxies are in front](https://github.com/koajs/koa/blob/master/docs/api/request.md#requestips), or all visitors share one count:

<!-- ts
import Koa from "koa";
export { app };
-->
```ts
const app = new Koa({ proxy: true, maxIpsCount: 1 });
```

Keep `maxIpsCount`. Without it, visitors can make up their address. Koa now trusts this header from everyone who connects, so make sure that your app can be reached only through the proxy.

Behind a CDN, the package [hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right address.

## Stop when the caller leaves

An export keeps running after its caller has left, and keeps its place. To stop it early, connect two signals:

<!-- ts
import Router from "@koa/router";
import { addressKey, concurrency, defineLimits } from "limitwell";
const router = new Router();
const limits = defineLimits({ exports: concurrency(2) });
declare function makeExport(signal: AbortSignal): Promise<string>;
-->
```ts
import { finished } from "node:stream";

router.get("/export", async (ctx) => {
  const left = new AbortController();
  finished(ctx.res, () => left.abort());

  try {
    const answer = await limits.run(
      { exports: addressKey(ctx.ip) },
      (held) => makeExport(held.signal),
      { signal: left.signal },
    );
    if (!answer.ok) ctx.status = 429;
    ctx.body = answer.ok ? answer.value : { message: "Your last exports are still running" };
  } catch (error) {
    if (!left.signal.aborted) throw error; // a caller who leaves isn't an error
  }
});
```

## Go further

- [Limit uploads and downloads](../guides/limit-uploads-and-downloads.md), which go on after your handler has returned
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
