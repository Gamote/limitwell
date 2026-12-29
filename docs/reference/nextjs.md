# Next.js package

Everything in [`@limitwell/nextjs`](https://www.npmjs.com/package/@limitwell/nextjs), by name. [The page about Next.js](../frameworks/nextjs.md) shows how to use it.

## `nextLimiter()`

```js
nextLimiter(limits, options?);
```

Makes a limiter out of your limits. The limiter goes around the handlers of your routes, and into `proxy.ts`.

```ts
// app/api/things/route.ts
import { nextLimiter } from "@limitwell/nextjs";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
const limiter = nextLimiter(limits, { headers: true });

const byAddress = ({ headers }: Request) =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "");

export const GET = limiter({ perVisitor: byAddress }, async () => Response.json(["a thing"]));
```

In your app, keep `limits` and `limiter` in [a file of their own](../frameworks/nextjs.md), since all routes share them.

| Argument  | Type   | What it is                                                |
| --------- | ------ | --------------------------------------------------------- |
| `limits`  | object | What [`defineLimits()`](settings.md#definelimits) returns |
| `options` | object | See below                                                 |

| Option                | Type                                                                            | Default                        | What it does                                                 |
| --------------------- | ------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------ |
| [`failed`](#failed)   | `(response, request) => boolean`                                                | required if you limit failures | Says whether a request failed, after your route has answered |
| [`refuse`](#refuse)   | `(refused, request) => Response \| undefined \| Promise<Response \| undefined>` | Limitwell's own answer         | Gives your own answer for a refused caller                   |
| [`headers`](#headers) | `boolean`, `HeaderStyle` or `HeaderStyle[]`                                     | `false`                        | Tells callers with every answer how much they have left      |
| `problemDetails`      | `boolean`                                                                       | `false`                        | Writes a refusal in the standard format for errors, RFC 9457 |

Returns the limiter, a function. [`limiter()`](#limiter) goes around a route, or into `proxy.ts`.

A refused caller gets a [status that fits the reason](calls.md#reasons), a sentence, and a `Retry-After` header if the time is known:

```json
{
  "statusCode": 429,
  "error": "Too Many Requests",
  "message": "Too many requests. Try again in 42 seconds",
  "limit": "perVisitor",
  "reason": "OVER_LIMIT"
}
```

`limit` is the name that you gave it, so your callers can read it. The time in `Retry-After` is up to a fifth longer than the one in the sentence, or a second for a short wait, so that programs don't all come back at once.

When `proxy.ts` refuses a server action, the answer is the sentence alone. The `action` then throws an error with that sentence in your page.

### `failed`

Your function looks at the answer of your route, and says whether the attempt failed:

```ts
// app/api/code/route.ts
import { nextLimiter } from "@limitwell/nextjs";
import { addressKey, defineLimits, failures } from "limitwell";

const limits = defineLimits({ codes: failures(5, { minutes: 15 }) });
const limiter = nextLimiter(limits, { failed: (response) => response.status === 401 });

const byAddress = ({ headers }: Request) =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "", { ipv6Prefix: 56 });

export const POST = limiter({ codes: byAddress }, async (request) => {
  const { code } = await request.json();
  return code === "123456" ? new Response("welcome") : new Response("Wrong code", { status: 401 });
});
```

`unauthorized()`, `forbidden()`, `notFound()` and `redirect()` count as the answer that they send, so `failed` sees their status, and `response.headers.get("location")` for a redirect. Any other error is a 500.

If the caller of such a route leaves early, the attempt counts as failed unless the route still answers with a success, so nobody can guess for free by leaving. An error is no success.

One function serves all your limits. If your routes show a failure in different ways, look at the `request` too. Leave the body of the response alone, since your caller still needs it.

### `refuse`

Your function gets the refusal, with [the fields of a refused `take()`](calls.md#limitstake), and returns your answer. Set `Retry-After` yourself. Only the [`headers`](#headers) that you switched on are added:

<!-- ts
import { nextLimiter } from "@limitwell/nextjs";
import { defineLimits, rate, Reason } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
const limiter = nextLimiter(limits, {
  refuse(refused) {
    if (refused.reason !== Reason.OVER_LIMIT) return;
    const headers = new Headers();
    if (refused.retryAfterSeconds) headers.set("retry-after", `${refused.retryAfterSeconds}`);
    return Response.json({ error: "slow_down", limit: refused.limit }, { status: 429, headers });
  },
});
```

When your function returns nothing, Limitwell's own answer goes out. So this one leaves the rarer [reasons](calls.md#reasons) to Limitwell, such as a request that can never pass, which needs another status than 429.

It may be `async`. If it throws, Next.js answers with a 500, and the caller stays refused.

To show a page of your own when `proxy.ts` refuses, return `NextResponse.rewrite(new URL("/slow-down", request.url), { status: 429 })`.

### `headers`

`true` sends `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. For the coming standard, import `HeaderStyle`. A list sends both:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
import { HeaderStyle, nextLimiter } from "@limitwell/nextjs";

const limiter = nextLimiter(limits, {
  headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
});
```

The first answer then has these:

```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 99
X-RateLimit-Reset: 60
RateLimit-Policy: "perVisitor";q=100;w=60
RateLimit: "perVisitor";a=99;w=60
```

[They work as on Fastify](fastify.md#headers), which also says when they are missing, such as while your store is away. What a handler throws, such as `redirect()`, goes out without them.

From `proxy.ts` they go out only when it refuses, since Next.js would send them in place of those of your route. If your routes send none, give `limiter()` a handler there: `() => NextResponse.next()`.

## `limiter()`

```js
limiter(who, handler?, options?);
```

Makes what a `route.ts` exports as `GET` or `POST`. Without a handler, it makes the `proxy` of [`proxy.ts`](../frameworks/nextjs.md#many-routes-at-once).

```ts
// app/api/invite/route.ts
import { nextLimiter } from "@limitwell/nextjs";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
const limiter = nextLimiter(limits);

const byAddress = ({ headers }: Request) =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "");

export const POST = limiter({ invites: byAddress }, () => new Response("invited"));
```

| Argument  | Type     | What it is                                                       |
| --------- | -------- | ---------------------------------------------------------------- |
| `who`     | object   | A function for each limit, which names the caller of a request   |
| `handler` | function | Your route. It gets the request and the context, as from Next.js |
| `options` | object   | See below. They need a handler                                   |

| Option              | Type                                 | Default        | What it does                                             |
| ------------------- | ------------------------------------ | -------------- | -------------------------------------------------------- |
| `cost`              | object, or a function of the request | 1 of each unit | Says what a request costs, such as `{ tokens: 500 }`     |
| `runWhenCallerLeft` | `boolean`                            | false          | Goes on also if the caller has left, as a webhook should |

The functions in `who` may be `async`. If one returns nothing, such as `undefined`, or throws an error, the request counts by its address, and your log says [`CALLER_MISSING`](notices.md#caller-missing). To leave a limit out for some requests, return [`skip`](settings.md#everyone-and-skip).

All functions are asked before the first limit counts. To look up a user only for requests that are within another limit, put one limiter into the other: `limiter({ perVisitor }, limiter({ perUser }, handler))`.

Next.js answers a route once for everybody if its handler reads nothing of the request. Around a limiter it doesn't, so every request is counted. If the file says `dynamic = "force-static"`, you get an error that tells you to take that line out. Take `generateStaticParams` out too: when its list is empty, Next.js answers every request to a route that reads its request with an error.

Estimate a cost that you don't know yet, and correct it in the route:

<!-- ts
import { nextLimiter } from "@limitwell/nextjs";
import { defineLimits, rate } from "limitwell";
declare function byAddress(request: Request): string;
declare function askModel(question: string): Promise<{ text: string; tokens: number }>;
-->
```ts
const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const limiter = nextLimiter(limits);

export const POST = limiter(
  { tokens: byAddress },
  async (request) => {
    const { question } = await request.json();
    const reply = await askModel(String(question));
    limiter.held(request)?.setCost({ tokens: reply.tokens });
    return new Response(reply.text);
  },
  { cost: { tokens: 2_000 } },
);
```

Name at least one limit, or you get a [`LimitError`](notices.md#mistakes-at-the-start) when Next.js loads the file.

## `limiter.held()`

```js
limiter.held(request);
```

Gives you what a request holds, in its handler.

```ts
// app/api/export/route.ts
import { nextLimiter } from "@limitwell/nextjs";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });
const limiter = nextLimiter(limits);

const byAddress = ({ headers }: Request) =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "");

export const GET = limiter({ exports: byAddress }, (request) => {
  const signal = limiter.held(request)?.signal;
  return Response.json({ willStop: signal !== undefined });
});
```

| Argument  | Type   | What it is                         |
| --------- | ------ | ---------------------------------- |
| `request` | object | The request that your handler gets |

Returns [what you hold](calls.md#what-you-hold), without `end`, for all limits that the request has met at its route. It's `undefined` if it has met none.

A limit on failures is over when your route has answered. If a stream has only such a limit, look at `request.signal` within it.
