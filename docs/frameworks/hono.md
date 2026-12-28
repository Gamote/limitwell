# Hono

```sh
pnpm add limitwell hono @hono/node-server
```

This page is for Hono on Node.

Check the limit in a middleware, above your routes:

```ts
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

const app = new Hono();

app.use(async (c, next) => {
  const ip = getConnInfo(c).remote.address ?? "";
  const answer = await limits.take({ perVisitor: addressKey(ip) });
  if (answer.ok) return next();
  c.header("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
  return c.json({ message: "Too many requests" }, 429);
});

app.get("/", (c) => c.text("hello"));

serve({ fetch: app.fetch, port: 3000 });
```

Each address gets 100 requests in any minute. [`addressKey`](../guides/identify-callers.md#users-and-visitors) turns the address into a caller, so that a visitor with many IPv6 addresses counts once.

## Signed-in users

Your own login code finds the user, here as `user`. Put the limits below it. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

```ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

const app = new Hono<{ Variables: { user?: { id: string } } }>();

// your login code, which calls c.set("user", …)

app.use(async (c, next) => {
  const user = c.get("user");
  const ip = getConnInfo(c).remote.address ?? "";
  const answer = await limits.take(user ? { perUser: user.id } : { perVisitor: addressKey(ip) });
  if (answer.ok) return next();
  c.header("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
  return c.json({ message: "Too many requests" }, 429);
});
```

## One route

Name the path that the middleware is for:

<!-- ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
import { addressKey, defineLimits, rate } from "limitwell";
const app = new Hono();
-->
```ts
const limits = defineLimits({
  invites: rate(20, { hours: 1 }),
});

app.use("/invite", async (c, next) => {
  const ip = getConnInfo(c).remote.address ?? "";
  const answer = await limits.take({ invites: addressKey(ip) });
  if (answer.ok) return next();
  return c.json({ message: "Too many invites" }, 429);
});
```

Send `Retry-After` here too, as in the first example. A route that you declare above the middleware, such as a health check, isn't limited.

## Slow work

`concurrency` limits how much runs at the same time. Wrap the work in `run`, and its place is free again when the work ends. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
const app = new Hono();
declare function makeExport(signal: AbortSignal): Promise<string>;
-->
```ts
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

app.get("/export", async (c) => {
  const ip = getConnInfo(c).remote.address ?? "";
  const { signal } = c.req.raw;
  try {
    const answer = await limits.run(
      { exports: addressKey(ip) },
      (held) => makeExport(held.signal),
      { signal },
    );
    if (answer.ok) return c.text(answer.value);
    return c.json({ message: "Your last exports are still running" }, 429);
  } catch (error) {
    if (!signal.aborted) throw error;
    return c.body(null); // a caller who leaves isn't an error
  }
});
```

The two signals stop the work when the caller leaves.

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in your route:

<!-- ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
const app = new Hono();
type Answer = { ok: true; value: boolean } | { ok: false };
declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->
```ts
app.post("/login", async (c) => {
  const form = await c.req.json<{ email?: unknown; password?: unknown }>().catch(() => null);
  const { email, password } = form ?? {};
  if (!email || !password || typeof email !== "string" || typeof password !== "string") {
    return c.json({ message: "Send an email and a password" }, 400);
  }

  const ip = getConnInfo(c).remote.address ?? "";
  const answer = await signIn(ip, email, password);
  if (!answer.ok) return c.json({ message: "Too many attempts" }, 429);
  if (!answer.value) return c.json({ message: "Wrong email or password" }, 401);
  return c.json({ welcome: true });
});
```

## Behind a proxy

Every connection now comes from the proxy. Read the visitor's address from the header that your proxy adds, and only from there:

<!-- ts
import { getConnInfo } from "@hono/node-server/conninfo";
export { visitorIp };
-->
```ts
import type { Context } from "hono";

const proxies = ["10.0.0.5"]; // your proxy, or "127.0.0.1" and "::1" on the same machine

function visitorIp(c: Context) {
  // Node can write 10.0.0.5 as ::ffff:10.0.0.5
  const from = getConnInfo(c).remote.address?.replace("::ffff:", "") ?? "";
  if (!proxies.includes(from)) return from;
  return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() ?? from;
}
```

Use it in place of `getConnInfo`. Behind a CDN or several proxies, the package [hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right address.

## Streams

A stream goes on after your handler has returned. Take its place with `hold`, and give it back when the stream ends:

<!-- ts
import { Hono } from "hono";
import { concurrency, defineLimits } from "limitwell";
const app = new Hono<{ Variables: { user: { id: string } } }>();
const limits = defineLimits({ exports: concurrency(2) });
declare function readRows(): AsyncIterable<string>;
-->
```ts
import { streamText } from "hono/streaming";

app.get("/rows", async (c) => {
  const held = await limits.hold({ exports: c.get("user").id });
  if (!held.ok) return c.json({ message: "Your last exports are still running" }, 429);

  return streamText(c, async (stream) => {
    try {
      for await (const row of readRows()) {
        if (stream.aborted) break;
        await stream.write(row);
      }
    } finally {
      await held.end();
    }
  });
});
```

## Go further

- [Limit an AI chat](../guides/limit-an-ai-chat.md) that streams its answers
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist. TypeScript needs `serve(…) as Server` there, with the type from `node:http`
