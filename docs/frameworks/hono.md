# Hono

```sh
pnpm add limitwell @limitwell/hono hono @hono/node-server
```

The package works with Hono 5, and with Hono 4 from 4.8 on. This page shows it on Node. On [Bun and Deno](#bun-and-deno), only two lines differ.

It gives you a limiter, which makes middleware. Put that above your routes:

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

Each address gets 100 requests in any minute. After that, the limiter answers with status 429, and the header `Retry-After` says when to come back.

Behind a proxy, `getConnInfo` gives the address of the proxy, and everybody counts as one. [Read the visitor's address](#behind-a-proxy) from the header that your proxy adds, or use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/hono.md).

## Signed-in users

Your own login code finds the user, here as `c.get("user")`. Put the limits below it. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

```ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { addressKey, defineLimits, rate, skip } from "limitwell";

type AppEnv = { Variables: { user?: { id: string; plan: "free" | "paid" } } };

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});
const limiter = honoLimiter(limits);

const byAddress = (c: Context) => addressKey(getConnInfo(c).remote.address);

const app = new Hono<AppEnv>();

// your login code, which calls c.set("user", …)

app.use(
  limiter({
    perUser: (c: Context<AppEnv>) => c.get("user")?.id ?? skip,
    perVisitor: (c: Context<AppEnv>) => (c.get("user") ? skip : byAddress(c)),
  }),
);
```

Write `Context<AppEnv>` as above, or TypeScript doesn't check what you read with `c.get()`.

`skip` means that the limit isn't for this request. On a route that is only for signed-in users, write `c.get("user")?.id ?? byAddress(c)` instead, so that it stays limited if your login code is ever missing there.

With [a number for each plan](../guides/offer-plans.md), one limit is enough. Visitors are a plan too:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { defineLimits, rate } from "limitwell";
type AppEnv = { Variables: { user?: { id: string; plan: "free" | "paid" } } };
const app = new Hono<AppEnv>();
declare function byAddress(c: Context): string;
-->
```ts
const limits = defineLimits({
  perCaller: rate({ visitor: 300, free: 60, paid: 1_000 }, { minutes: 1 }),
});
const limiter = honoLimiter(limits);

const findCaller = (c: Context<AppEnv>) => c.get("user") ?? { id: byAddress(c), plan: "visitor" };

app.use(limiter({ perCaller: findCaller }));
```

## One route

Name a limit at the route, and it holds there alone:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { type Context, type Handler, Hono } from "hono";
import { defineLimits, rate } from "limitwell";
const app = new Hono();
const makeLimiter = () => honoLimiter(limits);
declare const limiter: ReturnType<typeof makeLimiter>;
declare function byAddress(c: Context): string;
declare const sendInvite: Handler;
-->
```ts
const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
  invites: rate(20, { hours: 1 }),
});

app.get("/health", (c) => c.text("ok")); // above the limits, so it has none

app.use(limiter({ perVisitor: byAddress }));
app.post("/invite", limiter({ invites: byAddress }), sendInvite);
```

For a part of your app, name its paths: `app.use("/admin/*", limiter({ … }))`. That covers `/admin` too. Without the star, nothing below `/admin` is limited.

If a request meets the same limit twice, such as once for the app and once at the route, it counts once. This also holds for an app that you add with `app.route()`. An app inside `mount()` stands alone, and counts by itself.

## Slow work

`concurrency` limits how much runs at the same time. The place is free again when your answer is out. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
const app = new Hono();
const makeLimiter = () => honoLimiter(limits);
declare const limiter: ReturnType<typeof makeLimiter>;
declare function byAddress(c: Context): string;
declare function makeExport(signal: AbortSignal | undefined): Promise<string>;
-->
```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

app.get("/export", limiter({ exports: byAddress }), async (c) => {
  try {
    return c.text(await makeExport(limiter.held(c)?.signal));
  } catch (error) {
    if (!c.req.raw.signal.aborted) throw error;
    return c.body(null); // a caller who leaves isn't an error
  }
});
```

The signal stops the work when the caller leaves, and after 15 minutes. If yours takes longer, [say so](../limits/concurrency.md#work-that-takes-hours).

If a route answers first and goes on working, its place is free too early. Count such work by itself, with [`limits.run()`](../reference/calls.md#limitsrun).

A request that [waits](../limits/waiting.md) at its route keeps the places that it got further up in your app. So if one limit on slow work waits, name all of them in one call of `limiter`.

## Streams

A stream keeps its place until its last piece is out. Pass the signal to whatever makes the pieces, so that it stops when the caller leaves:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { concurrency, defineLimits } from "limitwell";
const app = new Hono();
const limiter = honoLimiter(defineLimits({ exports: concurrency(2) }));
declare function byAddress(c: Context): string;
declare function readRows(signal: AbortSignal | undefined): AsyncIterable<string>;
-->
```ts
import { streamText } from "hono/streaming";

app.get("/rows", limiter({ exports: byAddress }), (c) => {
  const signal = limiter.held(c)?.signal;
  return streamText(c, async (stream) => {
    try {
      for await (const row of readRows(signal)) await stream.write(row);
    } catch (error) {
      if (!c.req.raw.signal.aborted) throw error;
    }
  });
});
```

Then the place is free as soon as the caller has left. `stream.aborted` alone isn't enough: nobody can see when your loop has ended, so the place stays taken for 30 seconds.

`streamSSE`, a `Response` with a stream of your own and the answer of a `fetch` work in the same way. For a `fetch`, pass the signal on: `fetch(url, { signal })`.

A `Blob` on Node, or a large file on Bun, goes out without its length below such a limit. On Node, set the header `content-length` yourself.

## WebSockets

Hono tells a middleware when a WebSocket opens, and not when it closes. So a limit on open connections can't stand in front of the route. Take the place when the connection opens, and give it back when it closes:

<!-- ts
import { type Context, Hono } from "hono";
import type { UpgradeWebSocket } from "hono/ws";
const app = new Hono();
declare const upgradeWebSocket: UpgradeWebSocket;
declare function byAddress(c: Context): string;
-->
```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ chats: concurrency(3) }, { longestWork: { hours: 24 } });

const chat = upgradeWebSocket((c) => {
  const user = byAddress(c);
  let place: ReturnType<typeof limits.hold> | undefined;
  return {
    async onOpen(_event, ws) {
      place = limits.hold({ chats: user });
      if (!(await place).ok) ws.close(1013, "Too many open chats");
    },
    async onClose() {
      const held = await place;
      if (held?.ok) await held.end();
    },
  };
});

app.get("/chat", chat);
```

[`longestWork`](../limits/concurrency.md#work-that-takes-hours) says how long a connection may stay open. After that, its place is free again.

A limit on requests works in front of the route as everywhere, and so counts how often somebody connects.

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

For other attempts, such as codes from a text message, the limiter can count the ones that your route refuses. [`failed`](../reference/hono.md#failed) says which they are.

## Behind a proxy

Hono has no setting for this. Read the visitor's address from the header that your proxy adds, and only when the request comes from that proxy:

<!-- ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { addressKey } from "limitwell";
export { byAddress };
-->
```ts
import type { Context } from "hono";

const proxies = ["10.0.0.5"]; // your proxy, or "127.0.0.1" and "::1" on the same machine

function visitorIp(c: Context) {
  // Node and Bun can write 10.0.0.5 as ::ffff:10.0.0.5
  const from = getConnInfo(c).remote.address?.replace("::ffff:", "") ?? "";
  if (!proxies.includes(from)) return from;
  return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() ?? from;
}

const byAddress = (c: Context) => addressKey(visitorIp(c));
```

Your proxy has to write that header itself. For nginx, [add this line](../guides/identify-callers.md#ip-addresses), or it passes on whatever a visitor sends. The function above takes the last address in the header, which is then the one from your proxy.

Behind a CDN or several proxies, [Hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right one.

## A caller from the body

Put a validator above the limit, and its function can read what the validator gives:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { type Handler, Hono } from "hono";
import { defineLimits, rate } from "limitwell";
const app = new Hono();
const limiter = honoLimiter(defineLimits({ perInbox: rate(3, { hours: 1 }) }));
declare const sendResetMail: Handler;
-->
```ts
import { validator } from "hono/validator";

const readEmail = validator("json", (body, c) => {
  const email = body?.email;
  if (typeof email !== "string") return c.text("Send an email", 400);
  return { email: email.trim().toLowerCase() };
});
const perInbox = limiter({ perInbox: (c) => c.req.valid("json").email });

app.post("/reset-password", readEmail, perInbox, sendResetMail);
```

It works the same with the validators of other packages, such as [Zod's](https://hono.dev/docs/guides/validation#zod-validator-middleware).

## The order of your lines

Hono goes through your app from top to bottom. Keep this order:

1. `cors()`, so that a refusal has the CORS headers too, and `timeout()`, so that a route keeps its place until its work has really ended
2. The code that finds the user
3. Your limits for all routes
4. Your routes, with their own limits

If a route with a limit on slow work reads a body, put a validator above that limit. Otherwise someone who sends a body very slowly keeps a place for all that time.

## Bun and Deno

`getConnInfo` comes from another package there, and the app starts in another way:

| On   | Add                 | Import `getConnInfo` from      | Start the app with                         |
| ---- | ------------------- | ------------------------------ | ------------------------------------------ |
| Node | `@hono/node-server` | `"@hono/node-server/conninfo"` | `serve({ fetch: app.fetch, port: 3000 });` |
| Bun  | `@hono/bun`         | `"@hono/bun"`                  | `export default app;`                      |
| Deno | `@hono/deno`        | `"@hono/deno"`                 | `Deno.serve(app.fetch);`                   |

With Hono 4, import it from `"hono/bun"` or `"hono/deno"`, and add nothing.

On Bun, nobody has an address inside `mount()`, and not always below `bodyLimit()`. So put a limit by address above them.

To [stop without breaking off work](../guides/go-to-production.md#stop-without-breaking-off-work), keep what `Bun.serve({ fetch: app.fetch })` or `Deno.serve(app.fetch)` returns. Wait for its `stop()` on Bun, and for its `shutdown()` on Deno, before you close the limits.

With a limit on slow work, Deno prints once that `request.signal aborts on successful responses`. Limitwell knows that, so you can ignore it.

Cloudflare Workers runs many copies of your app, and each would count alone. Use [Cloudflare's own limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) there.

## Go further

- [See all options](../reference/hono.md#honolimiter), such as [your own answer](../reference/hono.md#refuse) to a refused caller
- [Switch to Limitwell](../guides/switch-to-limitwell.md#1-write-your-limits) from `hono-rate-limiter`
- [Test your limits](../guides/test-your-limits.md#with-hono) with `app.request()`
- [Go to production](../guides/go-to-production.md) with a short checklist. TypeScript needs `serve(…) as Server` there, with the type from `node:http`
