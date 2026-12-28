# Next.js

```sh
pnpm add limitwell @limitwell/store-redis ioredis
```

Put your limits into one file. This page uses the App Router, and Redis as the store, since [memory isn't enough here](#why-not-in-memory):

```ts
// lib/limits.ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { concurrency, defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

export const limits = defineLimits(
  {
    perVisitor: rate(100, { minutes: 1 }),
    exports: concurrency(2),
  },
  { store: redis(client, { app: "shop" }) },
);

/** The visitor's address, as your proxy saw it. */
export function visitorIp(headers: Headers) {
  return headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
}
```

Then check them at the top of a route handler:

```ts
// app/api/things/route.ts
import { addressKey } from "limitwell";
import { limits, visitorIp } from "@/lib/limits";

export async function GET(request: Request) {
  const answer = await limits.take({ perVisitor: addressKey(visitorIp(request.headers)) });
  if (!answer.ok) {
    const headers = { "Retry-After": `${answer.retryAfterSeconds ?? 1}` };
    return Response.json({ message: "Too many requests" }, { status: 429, headers });
  }

  return Response.json(["a thing"]);
}
```

Each address gets 100 requests in any minute. [`addressKey`](../guides/identify-callers.md#users-and-visitors) turns the address into a caller, so that a visitor with many IPv6 addresses counts once.

## Signed-in users

In `lib/limits.ts`, give users a limit of their own, and visitors a larger number, since a whole office can share one address:

<!-- ts
import { redis } from "@limitwell/store-redis";
import type { Redis } from "ioredis";
import { concurrency, defineLimits, rate } from "limitwell";
declare const client: Redis;
-->
```ts
export const limits = defineLimits(
  {
    perUser: rate(100, { minutes: 1 }),
    perVisitor: rate(600, { minutes: 1 }),
    exports: concurrency(2),
  },
  { store: redis(client, { app: "shop" }) },
);
```

Then find the user from your session, and choose between the two:

<!-- ts
import { addressKey, defineLimits, rate } from "limitwell";
import { visitorIp } from "@/lib/limits";
const limits = defineLimits({ perUser: rate(100, { minutes: 1 }), perVisitor: rate(600, { minutes: 1 }) });
declare function findUser(): Promise<{ id: string } | null>;
declare const request: Request;
export { answer };
-->
```ts
const user = await findUser(); // your own code
const answer = await limits.take(
  user ? { perUser: user.id } : { perVisitor: addressKey(visitorIp(request.headers)) },
);
```

## Many routes at once

[`proxy.ts`](https://nextjs.org/docs/app/api-reference/file-conventions/proxy) runs before every request that its `matcher` names:

```ts
// proxy.ts
import { addressKey } from "limitwell";
import { limits, visitorIp } from "@/lib/limits";

export async function proxy(request: Request) {
  const answer = await limits.take({ perVisitor: addressKey(visitorIp(request.headers)) });
  if (answer.ok) return;
  const headers = { "Retry-After": `${answer.retryAfterSeconds ?? 1}` };
  return Response.json({ message: "Too many requests" }, { status: 429, headers });
}

export const config = { matcher: "/api/:path*" };
```

Then take the same limit out of the route handlers, or each request counts twice. If your `matcher` names pages too, every link that Next.js loads ahead counts as well.

An older Next.js ignores `proxy.ts`, and then nothing is limited. [Its page](https://nextjs.org/docs/app/api-reference/file-conventions/proxy#version-history) says from which version it works, and what came before. In the older `middleware.ts`, Limitwell needs `runtime: "nodejs"` in `config`. Leave that out in `proxy.ts`, or Next.js doesn't build your app.

## Slow work

`concurrency` limits how much runs at the same time. Wrap the work in `run`, and its place is free again when the work ends. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
// lib/exports.ts
export declare function makeExport(signal: AbortSignal): Promise<string>;
-->

```ts
// app/api/export/route.ts
import { addressKey } from "limitwell";
import { makeExport } from "@/lib/exports";
import { limits, visitorIp } from "@/lib/limits";

export async function GET(request: Request) {
  const { headers, signal } = request;
  try {
    const answer = await limits.run(
      { exports: addressKey(visitorIp(headers)) },
      (held) => makeExport(held.signal),
      { signal },
    );
    if (answer.ok) return new Response(answer.value);
    return Response.json({ message: "Your last exports are still running" }, { status: 429 });
  } catch (error) {
    if (!signal.aborted) throw error;
    return new Response(null); // a caller who leaves isn't an error
  }
}
```

The two signals stop the work when the caller leaves. A handler that streams its answer needs [`hold`](../guides/limit-an-ai-chat.md#return-a-stream) instead.

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in a server action. Leave the `.ts` out of the imports that you copy from there, and [give the login your store](../guides/protect-a-login.md#with-several-servers), since memory isn't enough here either. For that, write `export const store = redis(client, { app: "shop" })` in `lib/limits.ts`, and use it for both:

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

## Behind a proxy

Next.js shows your code only the headers of a request. So `visitorIp` takes the last address in `X-Forwarded-For`, the one that your proxy added. A visitor can make up all the others.

- On Vercel this works as it is, since [Vercel writes the header itself](https://vercel.com/docs/headers/request-headers#x-forwarded-for).
- On your own server, put a proxy in front, [as Next.js recommends](https://nextjs.org/docs/app/guides/self-hosting#reverse-proxy), and [let it set the header](../guides/identify-callers.md#ip-addresses). Without one it seems to work, but visitors can choose their address.
- Behind a CDN or several proxies, the package [hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nextjs.md) finds the right one.

## Stop your app

`next start` answers the open requests by itself before it ends, so there is nothing to write.

## Why not in memory

Next.js loads `lib/limits.ts` three times: for route handlers, for pages with their server actions, and for `proxy.ts`. In memory, each of the three counts alone, even on a single server.

In Redis or Valkey they share one count, and so do all your servers.

## Go further

- [Limit an AI chat](../guides/limit-an-ai-chat.md) that streams its answers
- [Choose a store](../stores/README.md), and see the other clients for Redis
- [Go to production](../guides/go-to-production.md) with a short checklist
