# Next.js

```sh
pnpm add limitwell @limitwell/nextjs @limitwell/store-redis ioredis
```

The package works with Next.js 16 and its App Router, on Node.js and not in the Edge runtime. Put your limits into one file, with Redis as the store, since [memory isn't enough here](#why-not-in-memory):

```ts
// lib/limits.ts
import { nextLimiter } from "@limitwell/nextjs";
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { addressKey, concurrency, defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

export const store = redis(client, { app: "shop" });

export const limits = defineLimits(
  {
    perVisitor: rate(100, { minutes: 1 }),
    exports: concurrency(2),
  },
  { store },
);

export const limiter = nextLimiter(limits);

/** The visitor's address, as your proxy saw it. */
export function visitorIp(headers: Headers) {
  return headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
}

export const byAddress = ({ headers }: Request) => addressKey(visitorIp(headers));
```

If Redis can't be reached during `next build`, the log says `Redis: no connection`. The build goes on without it.

Then put the limiter around the handler of a route:

```ts
// app/api/things/route.ts
import { byAddress, limiter } from "@/lib/limits";

export const GET = limiter({ perVisitor: byAddress }, async () => {
  return Response.json(["a thing"]);
});
```

Each address gets 100 requests in any minute, on all routes with this limit together. After that, the limiter answers with status 429, and the header `Retry-After` says when to come back.

Your handler gets the same request and the same `params` as without a limit:

<!-- ts
import { byAddress, limiter } from "@/lib/limits";
declare function findThing(id: string): Promise<{ name: string }>;
-->
```ts
// app/api/things/[id]/route.ts
import type { NextRequest } from "next/server";

type Context = { params: Promise<{ id: string }> };

export const GET = limiter(
  { perVisitor: byAddress },
  async (_: NextRequest, { params }: Context) => {
    const { id } = await params;
    return Response.json(await findThing(id));
  },
);
```

`visitorIp` relies on a proxy in front of your app, such as Vercel's. [Without one](#behind-a-proxy), visitors can choose their address.

## Many routes at once

[`proxy.ts`](https://nextjs.org/docs/app/api-reference/file-conventions/proxy) runs before every request that its `matcher` names. Leave the handler out, and whoever is within the limit goes on to the route or the page:

```ts
// proxy.ts
import { byAddress, limiter } from "@/lib/limits";

export const proxy = limiter({ perVisitor: byAddress });

export const config = { matcher: "/api/:path*" };
```

Put the file beside your `app` folder, in `src` if that is where `app` is, or Next.js never runs it.

Then take the same limit out of the routes, or each request counts twice. If your `matcher` names pages too, every link that Next.js loads ahead counts as well.

If you have a `proxy` function already, wrap it as you would a handler: `limiter({ perVisitor: byAddress }, (request) => { … })`.

`proxy.ts` never learns when a route has ended. So [slow work](#slow-work) and [failed attempts](../reference/nextjs.md#failed) are limited at their route, and a limiter that tries it here throws an error that says so.

## Signed-in users

In Next.js you find a user with `await`, so the function that names the caller may be `async`. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

<!-- ts
import { nextLimiter } from "@limitwell/nextjs";
import { defineLimits, rate, type Store } from "limitwell";
import type { NextRequest } from "next/server";
import { byAddress } from "@/lib/limits";
declare const store: Store;
declare function findUser(): Promise<{ id: string } | null>;
export { GET };
const GET = () => limiter({ perCaller: findCaller }, async () => Response.json([]));
-->
```ts
const limits = defineLimits(
  { perCaller: rate({ visitor: 600, user: 100 }, { minutes: 1 }) },
  { store },
);
const limiter = nextLimiter(limits);

async function findCaller(request: NextRequest) {
  const user = await findUser(); // your own code
  if (!user) return { id: byAddress(request), plan: "visitor" as const };
  return { id: user.id, plan: "user" as const };
}
```

`limiter({ perCaller: findCaller }, …)` then goes around each route. [A number for each plan](../guides/offer-plans.md) works the same way.

On a route that is only for signed-in users, count everybody else by address, so that they stay limited too. Your handler refuses them, since a limit isn't a lock:

<!-- ts
import { nextLimiter } from "@limitwell/nextjs";
import { defineLimits, rate } from "limitwell";
import { byAddress } from "@/lib/limits";
const limiter = nextLimiter(defineLimits({ perUser: rate(100, { minutes: 1 }) }));
declare function findUser(): Promise<{ id: string; name: string } | null>;
-->
```ts
// app/api/me/route.ts
import type { NextRequest } from "next/server";

async function byUser(request: NextRequest) {
  const user = await findUser();
  return user?.id ?? byAddress(request);
}

export const GET = limiter({ perUser: byUser }, async () => {
  const user = await findUser();
  if (!user) return Response.json({ message: "Sign in first" }, { status: 401 });
  return Response.json({ name: user.name });
});
```

Both functions get the same `request`. If it takes long to find a user, keep them in a `WeakMap` with the request as the key.

At a route, a function that names the caller can answer the request itself with `redirect("/login")` or `notFound()`. The other limits of the route still count it. `unauthorized()` and `forbidden()` only do so once you have [switched them on](https://nextjs.org/docs/app/api-reference/config/next-config-js/authInterrupts). Until then they are an error like any other: the request counts by its address, and goes on to your handler.

## Slow work

`concurrency` limits how much runs at the same time. The place is free again when your answer is out. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
// lib/exports.ts
export declare function makeExport(signal: AbortSignal | undefined): Promise<string>;
-->

```ts
// app/api/export/route.ts
import { makeExport } from "@/lib/exports";
import { byAddress, limiter } from "@/lib/limits";

export const GET = limiter({ exports: byAddress }, async (request) => {
  const signal = limiter.held(request)?.signal;
  return new Response(await makeExport(signal));
});
```

The signal stops the work when the caller leaves, and after 15 minutes. If yours takes longer, [say so](../limits/concurrency.md#work-that-takes-hours). An error that comes from the signal of a caller who has left stays out of your log.

To say in your own words what is in the way, look for `refused.limit === "exports"` in [`refuse`](../reference/nextjs.md#refuse).

What you start with [`after()`](https://nextjs.org/docs/app/api-reference/functions/after) goes on without a place. Count such work by itself, with [`limits.run()`](../reference/calls.md#limitsrun).

## Streams

A stream keeps its place until its last piece is out. Pass the signal to whatever makes the pieces, so that it stops when the caller leaves:

<!-- ts
import { byAddress, limiter } from "@/lib/limits";
declare function readRows(signal: AbortSignal | undefined): AsyncGenerator<string>;
-->
```ts
// app/api/rows/route.ts
export const GET = limiter({ exports: byAddress }, (request) => {
  const rows = readRows(limiter.held(request)?.signal);
  const body = new ReadableStream<string>({
    async pull(controller) {
      const { done, value } = await rows.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
  });
  return new Response(body.pipeThrough(new TextEncoderStream()));
});
```

Then the place is free as soon as the caller has left. If your source doesn't stop, nobody can see when it has ended, and the place stays taken for 30 seconds. The same goes for a `HEAD` request, for which Next.js runs your `GET`.

The answer of a `fetch` works in the same way: `return fetch(url, { signal })`.

For [an AI chat](../guides/limit-an-ai-chat.md), limit the tokens too. Begin with an estimate, and set the real number while the answer is on its way:

<!-- ts
import { nextLimiter } from "@limitwell/nextjs";
import { concurrency, defineLimits, rate } from "limitwell";
const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
  chats: concurrency(2),
});
const limiter = nextLimiter(limits);
declare function byUser(): Promise<string>;
type Piece = { text: string; tokensSoFar: number };
declare function askModel(question: string, signal?: AbortSignal): AsyncIterable<Piece>;
-->
```ts
// app/api/chat/route.ts
export const POST = limiter(
  { tokens: byUser, chats: byUser },
  async (request) => {
    const { question } = await request.json();
    const held = limiter.held(request);

    const answer = new ReadableStream<string>({
      async start(controller) {
        for await (const piece of askModel(String(question), held?.signal)) {
          held?.setCost({ tokens: piece.tokensSoFar });
          controller.enqueue(piece.text);
        }
        controller.close();
      },
    });
    return new Response(answer.pipeThrough(new TextEncoderStream()));
  },
  { cost: { tokens: 4_000 } },
);
```

## A login

A form calls a server action, which no limiter can stand around. Call `signIn` from [Protect a login](../guides/protect-a-login.md) in it:

<!-- ts
// lib/sign-in.ts
type Answer = { ok: true; value: boolean } | { ok: false; retryAfterSeconds?: number };
export declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->

```ts
// app/login/actions.ts
"use server";

import { headers } from "next/headers";
import { visitorIp } from "@/lib/limits";
import { signIn } from "@/lib/sign-in";

export async function login(_previous: string, form: FormData) {
  const email = form.get("email");
  const password = form.get("password");
  if (!email || !password || typeof email !== "string" || typeof password !== "string") {
    return "Send an email and a password";
  }

  const answer = await signIn(visitorIp(await headers()), email, password);
  if (!answer.ok) return "Too many attempts. Try again later";
  return answer.value ? "Welcome" : "Wrong email or password";
}
```

[`useActionState`](https://react.dev/reference/react/useActionState) shows the text in your form.

In `lib/sign-in.ts`, leave the `.ts` out of the imports that you copy from the guide, and [give the login the `store`](../guides/protect-a-login.md#with-several-servers) from `lib/limits.ts`.

For a route that checks something, such as a code from a text message, the limiter can count the attempts that it refuses. [`failed`](../reference/nextjs.md#failed) says which they are.

## Behind a proxy

Next.js shows your code only the headers of a request. So `visitorIp` takes the last address in `X-Forwarded-For`, the one that your proxy added. A visitor can make up all the others.

- On Vercel this works as it is, since [Vercel writes the header itself](https://vercel.com/docs/headers/request-headers#x-forwarded-for).
- On your own server, put a proxy in front, [as Next.js recommends](https://nextjs.org/docs/app/guides/self-hosting#reverse-proxy), and [let it set the header](../guides/identify-callers.md#ip-addresses). Without one it seems to work, but visitors can choose their address.
- Behind a CDN or several proxies, [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nextjs.md) finds the right one.

## A caller from the body

A body can be read once. So read a copy of it, and leave the request to your handler:

<!-- ts
import { nextLimiter } from "@limitwell/nextjs";
import { defineLimits, rate, skip } from "limitwell";
const limiter = nextLimiter(defineLimits({ perInbox: rate(3, { hours: 1 }) }));
declare function sendResetMail(request: Request): Promise<Response>;
-->
```ts
// app/api/reset-password/route.ts
import type { NextRequest } from "next/server";

async function byInbox(request: NextRequest) {
  const body = await request
    .clone()
    .json()
    .catch(() => null);
  if (typeof body?.email !== "string") return skip; // your handler refuses this one
  return body.email.trim().toLowerCase();
}

export const POST = limiter({ perInbox: byInbox }, sendResetMail);
```

## While you develop

After each change to `lib/limits.ts`, `next dev` runs the file again, and the old connection to Redis stays open. Keep one client in `globalThis`, as you may do for your database:

```ts
// lib/redis.ts
import { Redis } from "ioredis";

function connect() {
  const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    socketTimeout: 15_000,
  });
  client.on("error", (error) => console.error("Redis:", error.message || "no connection"));
  return client;
}

const kept = globalThis as { redisClient?: Redis };
kept.redisClient ??= connect();
export const client = kept.redisClient;
```

Without a Redis on your computer, your limits still work: each process counts alone, and your log says [`STORE_DOWN`](../reference/notices.md#store-down). To try them without that line, leave `{ store }` out.

## Stop your app

`next start` answers the open requests by itself before it ends, so there is nothing to write.

On a host that stops your app as soon as an answer is out, Limitwell asks Next.js to keep it awake until the store has the place back.

## Why not in memory

Next.js loads `lib/limits.ts` three times: for routes, for pages with their server actions, and for `proxy.ts`. In memory, each of the three counts alone, even on a single server.

In Redis or Valkey they share one count, and so do all your servers.

Each of the three also looks after its store alone. So a line in your log about the store can come three times, and while the store is away, a request with one limit in `proxy.ts` and one at its route waits for it twice.

## Go further

- [See all options](../reference/nextjs.md#nextlimiter), such as [your own answer](../reference/nextjs.md#refuse) to a refused caller
- [Switch to Limitwell](../guides/switch-to-limitwell.md#1-write-your-limits) from `@upstash/ratelimit`
- [Test your limits](../guides/test-your-limits.md#in-nextjs) without a server
- [Choose a store](../stores/README.md), and see the other clients for Redis
- [Go to production](../guides/go-to-production.md) with a short checklist
