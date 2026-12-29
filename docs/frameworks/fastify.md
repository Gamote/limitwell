# Fastify

```sh
pnpm add limitwell @limitwell/fastify fastify
```

The package works with Fastify 5.

It gives you a limiter, which is a Fastify plugin. Register it above your routes:

```ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});
const limiter = fastifyLimiter(limits);

const app = Fastify({ logger: true });
await app.register(limiter, { perVisitor: (request) => addressKey(request.ip) });

app.get("/", () => "hello");

await app.listen({ port: 3000 });
```

Each address gets 100 requests in any minute. After that, the limiter answers with status 429, and the header `Retry-After` says when to come back.

Behind a proxy, `request.ip` is only right if Fastify [knows that proxy](#behind-a-proxy). For a more reliable address, use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/fastify.md).

## Signed-in users

Find the user in a hook above the limiter. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

<!-- ts
// find-user.ts
interface User {
  id: string;
  plan: "free" | "paid";
}
export declare function findUser(authorization: string | undefined): Promise<User | null>;
-->

```ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, defineLimits, rate, skip } from "limitwell";
import { findUser } from "./find-user.ts"; // your own code

// only for TypeScript, which has to know what the hook sets
declare module "fastify" {
  interface FastifyRequest {
    user: { id: string; plan: "free" | "paid" } | null;
  }
}

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});
const limiter = fastifyLimiter(limits);

const app = Fastify({ logger: true });

app.decorateRequest("user", null);
app.addHook("onRequest", async (request) => {
  request.user = await findUser(request.headers.authorization);
});

await app.register(limiter, {
  perUser: (request) => (request.user ? request.user.id : skip),
  perVisitor: (request) => (request.user ? skip : addressKey(request.ip)),
});
```

`skip` means that the limit isn't for this request. On a route that is only for signed-in users, write `request.user?.id ?? addressKey(request.ip)` instead, so that it stays limited if your login code is ever missing there.

With [a number for each plan](../guides/offer-plans.md), one limit is enough. Visitors are a plan too:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, defineLimits, rate } from "limitwell";
const app = Fastify();
-->
```ts
const limits = defineLimits({
  perCaller: rate({ visitor: 300, free: 60, paid: 1_000 }, { minutes: 1 }),
});
const limiter = fastifyLimiter(limits);

await app.register(limiter, {
  perCaller: (request) => request.user ?? { id: addressKey(request.ip), plan: "visitor" },
});
```

## One route

`limiter.route` adds a limit to a single route, and `limiter.skip` leaves a route out:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify, { type FastifyRequest, type RouteHandlerMethod } from "fastify";
import { addressKey, defineLimits, rate } from "limitwell";
const app = Fastify();
const makeLimiter = () => fastifyLimiter(limits);
declare const limiter: ReturnType<typeof makeLimiter>;
declare const sendInvite: RouteHandlerMethod;
-->
```ts
const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
  invites: rate(20, { hours: 1 }),
});

const byAddress = (request: FastifyRequest) => addressKey(request.ip);

app.post("/invite", limiter.route({ invites: byAddress }), sendInvite);
app.get("/health", limiter.skip, () => "ok");
```

Keep both below the limiter, or your app doesn't start. A route without either is limited wherever it stands.

Other options go beside it: `{ ...limiter.route({ invites: byAddress }), schema }`.

## Slow work

`concurrency` limits how much runs at the same time. The limiter gives the place back when your handler has ended. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify, { type FastifyRequest } from "fastify";
import { addressKey } from "limitwell";
const app = Fastify();
const makeLimiter = () => fastifyLimiter(limits);
const byAddress = (request: FastifyRequest) => addressKey(request.ip);
declare const limiter: ReturnType<typeof makeLimiter>;
declare function makeExport(signal: AbortSignal | undefined): Promise<string>;
-->
```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

app.get("/export", limiter.route({ exports: byAddress }), async (request, reply) => {
  try {
    return await makeExport(limiter.held(request)?.signal);
  } catch (error) {
    if (!reply.raw.destroyed) throw error; // a caller who leaves isn't an error
  }
});
```

The signal stops the work when the caller leaves. Write such a handler as an `async` function that returns its answer, so that the limiter sees when it ends. If it waits for `reply`, or returns a stream, a caller who reads nothing can keep the place for up to twice [`longestWork`](../reference/settings.md#definelimits).

Work beside the answer, as in `await Promise.all([reply, work()])`, can lose its place as soon as the caller leaves. Count such work by itself, with [`limits.run()`](../reference/calls.md#limitsrun).

## Streams

If your handler returns a stream, its place is free when the stream closes.

- If you write the stream yourself, make it with [`Readable.from`](https://nodejs.org/api/stream.html#streamreadablefromiterable-options). That one closes only when its work has stopped
- Return a web stream as it is, and pass `limiter.held(request)?.signal` to what fills it, such as `fetch`. If that doesn't stop at once, its place stays taken for 30 seconds after the caller has left. Don't pass the stream through `Readable.fromWeb`, which can give the place back while the work goes on

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in your route:

<!-- ts
import Fastify from "fastify";
const app = Fastify();
type Answer = { ok: true; value: boolean } | { ok: false };
declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->
```ts
type Login = { Body: { email: string; password: string } };

const body = {
  type: "object",
  required: ["email", "password"],
  properties: {
    email: { type: "string", pattern: "@" },
    password: { type: "string", minLength: 1 },
  },
};

app.post<Login>("/login", { schema: { body } }, async (request, reply) => {
  const { email, password } = request.body;
  const answer = await signIn(request.ip, email, password);
  if (!answer.ok) return reply.code(429).send({ message: "Too many attempts" });
  if (!answer.value) return reply.code(401).send({ message: "Wrong email or password" });
  return { welcome: true };
});
```

With [the schema](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/), Fastify refuses an empty email or password itself, before it counts as a wrong one.

What Limitwell [has to tell you](../reference/notices.md) about the limits of `signIn` goes to the console and not to Fastify's log, unless you give them a [`log`](../reference/notices.md#a-notice).

## Behind a proxy

Tell Fastify which proxy to trust, or all visitors share one count:

<!-- ts
import Fastify from "fastify";
export { app };
-->
```ts
const app = Fastify({ trustProxy: "10.0.0.5" }); // the address of your proxy
```

If the proxy runs on the same machine, write [`"loopback"`](https://fastify.dev/docs/latest/Reference/Server/#trustproxy). Don't write a number: Fastify may then trust no proxy, and all visitors share one count.

With `true`, visitors can make up their address, unless [your host replaces the header](../reference/notices.md#framework-trusts-every-proxy). On a server that they reach without a proxy, leave `trustProxy` off. Behind a CDN or several proxies, [Hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right one.

## A caller from the body

The body isn't there yet when a request arrives. Wrap the function in `beforeHandler`, and the limit is checked after the body has been read:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify, { type RouteHandlerMethod } from "fastify";
import { defineLimits, rate } from "limitwell";
const app = Fastify();
const limiter = fastifyLimiter(defineLimits({ perInbox: rate(3, { hours: 1 }) }));
declare const sendResetMail: RouteHandlerMethod;
-->
```ts
import { beforeHandler } from "@limitwell/fastify";

const inbox = beforeHandler((request) => {
  const { email } = request.body as { email: string };
  return email.trim().toLowerCase();
});

app.post("/reset-password", limiter.route({ perInbox: inbox }), sendResetMail);
```

If such a route has several limits, wrap the functions of all. Otherwise the early ones count a request that a later one refuses.

## The order of your plugins

Fastify runs hooks in the order in which you add them. Keep this order:

1. `@fastify/cors`, so that a refusal has the CORS headers too
2. The hook that finds the user
3. Your limits
4. Your routes

If one part of your app needs limits of its own, register the limiter in the app first, and then again in that [scope](https://fastify.dev/docs/latest/Reference/Encapsulation/). The other way round, the limits of the app wouldn't hold there, so your app doesn't start. The error says what to move.

## Stop your app

Close Fastify first, which answers the open requests, and then the limits:

<!-- ts
import Fastify from "fastify";
import { defineLimits, rate } from "limitwell";
const app = Fastify();
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
process.once("SIGTERM", async () => {
  setTimeout(() => process.exit(1), 20_000).unref(); // in case a request never ends
  setInterval(() => app.server.closeIdleConnections(), 500).unref(); // browsers keep them open

  await app.close();
  await limits.close({ within: { seconds: 10 } });
  process.exit(0);
});
```

Give `listen` a `host`: `"127.0.0.1"` if your proxy runs on the same machine, or `"0.0.0.0"` if other machines connect to your app. Without one, Fastify doesn't wait for open requests to `127.0.0.1`.

If you have several sets of limits, such as one for [a login](#a-login), close them at the same time, with `Promise.all`. One after the other could take longer than the 20 seconds. [Your platform has to wait that long](../guides/go-to-production.md#stop-without-breaking-off-work) too.

## Go further

- [See all options](../reference/fastify.md#fastifylimiter), such as [your own answer](../reference/fastify.md#refuse) to a refused caller
- [Switch to Limitwell](../guides/switch-to-limitwell.md#1-write-your-limits) from `@fastify/rate-limit`
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
