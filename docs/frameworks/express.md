# Express

```sh
pnpm add limitwell express
```

Check the limit in a middleware, above your routes:

```ts
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

const app = express();

app.use(async (req, res, next) => {
  const answer = await limits.take({ perVisitor: addressKey(req.ip ?? "") });
  if (answer.ok) return next();
  res.set("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
  res.status(429).json({ message: "Too many requests" });
});

app.get("/", (req, res) => {
  res.send("hello");
});

app.listen(3000);
```

Each address gets 100 requests in any minute. [`addressKey`](../guides/identify-callers.md#users-and-visitors) turns the address into a caller, so that a visitor with many IPv6 addresses counts once.

Keep the middleware above `express.json()`, so that Express doesn't read the body of a refused request.

## Signed-in users

Your own login code finds the user, here as `req.user`. Put the limits below it. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

```ts
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

// only for TypeScript, which has to know what your login code sets
declare global {
  namespace Express {
    interface Request {
      user?: { id: string };
    }
  }
}

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

const app = express();

// your login code, which sets req.user

app.use(async (req, res, next) => {
  const answer = await limits.take(
    req.user ? { perUser: req.user.id } : { perVisitor: addressKey(req.ip ?? "") },
  );
  if (answer.ok) return next();
  res.set("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
  res.status(429).json({ message: "Too many requests" });
});
```

## One route

Put a middleware on the route instead of the app:

<!-- ts
import express, { type RequestHandler } from "express";
import { addressKey, defineLimits, rate } from "limitwell";
const app = express();
declare const sendInvite: RequestHandler;
-->
```ts
const limits = defineLimits({
  invites: rate(20, { hours: 1 }),
});

app.post(
  "/invite",
  async (req, res, next) => {
    const answer = await limits.take({ invites: addressKey(req.ip ?? "") });
    if (answer.ok) next();
    else res.status(429).json({ message: "Too many invites" });
  },
  sendInvite,
);
```

Send `Retry-After` here too, as in the first example. A route that you declare above the middleware, such as a health check, isn't limited.

## Slow work

`concurrency` limits how much runs at the same time. Wrap the work in `run`, and its place is free again when the work ends. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import express from "express";
const app = express();
declare function makeExport(): Promise<string>;
-->
```ts
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

app.get("/export", async (req, res) => {
  const answer = await limits.run({ exports: addressKey(req.ip ?? "") }, () => makeExport());
  if (answer.ok) res.send(answer.value);
  else res.status(429).json({ message: "Your last exports are still running" });
});
```

If your work fails, `run` throws its error. Handle it like any other error in an async route.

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

## Behind a proxy

Tell Express [which proxy to trust](https://expressjs.com/en/guide/behind-proxies/), or all visitors share one count:

<!-- ts
import express from "express";
const app = express();
-->
```ts
app.set("trust proxy", "10.0.0.5"); // the address of your proxy
```

If the proxy runs on the same machine, write `"loopback"`.

With `true`, visitors can make up their address, unless your host replaces the header `X-Forwarded-For`. Behind a CDN or several proxies, the package [hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right one.

## Stop when the caller leaves

An export keeps running after its caller has left, and keeps its place. To stop it early, connect two signals:

<!-- ts
import express from "express";
import { addressKey, concurrency, defineLimits } from "limitwell";
const app = express();
const limits = defineLimits({ exports: concurrency(2) });
declare function makeExport(signal: AbortSignal): Promise<string>;
-->
```ts
import { finished } from "node:stream";

app.get("/export", async (req, res) => {
  const left = new AbortController();
  finished(res, () => left.abort());

  try {
    const answer = await limits.run(
      { exports: addressKey(req.ip ?? "") },
      (held) => makeExport(held.signal),
      { signal: left.signal },
    );
    if (answer.ok) res.send(answer.value);
    else res.status(429).json({ message: "Your last exports are still running" });
  } catch (error) {
    if (!left.signal.aborted) throw error; // a caller who leaves isn't an error
  }
});
```

## Go further

- [Switch to Limitwell](../guides/switch-to-limitwell.md#1-write-your-limits) from `express-rate-limit`
- [Limit uploads and downloads](../guides/limit-uploads-and-downloads.md), which go on after your handler has returned
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
