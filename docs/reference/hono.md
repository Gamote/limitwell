# Hono package

Everything in [`@limitwell/hono`](https://www.npmjs.com/package/@limitwell/hono), by name. [The page about Hono](../frameworks/hono.md) shows how to use it.

## `honoLimiter()`

```js
honoLimiter(limits, options?);
```

Makes a limiter out of your limits. The limiter makes the middleware that stands in front of your routes.

```ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { Hono } from "hono";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
const limiter = honoLimiter(limits, { headers: true });

const app = new Hono();
app.use(limiter({ perVisitor: (c) => addressKey(getConnInfo(c).remote.address) }));
```

| Argument  | Type   | What it is                                                |
| --------- | ------ | --------------------------------------------------------- |
| `limits`  | object | What [`defineLimits()`](settings.md#definelimits) returns |
| `options` | object | See below                                                 |

| Option                | Type                                                                      | Default                        | What it does                                                 |
| --------------------- | ------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------ |
| [`failed`](#failed)   | `(c) => boolean`                                                          | required if you limit failures | Says whether a request failed, after your route has answered |
| [`refuse`](#refuse)   | `(refused, c) => Response \| undefined \| Promise<Response \| undefined>` | Limitwell's own answer         | Gives your own answer for a refused caller                   |
| [`headers`](#headers) | `boolean`, `HeaderStyle` or `HeaderStyle[]`                               | `false`                        | Tells callers with every answer how much they have left      |
| `problemDetails`      | `boolean`                                                                 | `false`                        | Writes a refusal in the standard format for errors, RFC 9457 |

Returns the limiter, a function. [`limiter()`](#limiter) takes the limits for some of your routes, or for all.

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

This is an answer, and no error, so it doesn't go to your `app.onError()`.

### `failed`

Your function looks at the answer of your route, and says whether the attempt failed:

```ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { addressKey, defineLimits, failures } from "limitwell";

const limits = defineLimits({ codes: failures(5, { minutes: 15 }) });
const limiter = honoLimiter(limits, { failed: (c) => c.res.status === 401 });

const byAddress = (c: Context) => addressKey(getConnInfo(c).remote.address, { ipv6Prefix: 56 });

const app = new Hono();
app.post("/code", limiter({ codes: byAddress }), async (c) => {
  const { code } = await c.req.json<{ code?: unknown }>();
  return code === "123456" ? c.text("welcome") : c.text("Wrong code", 401);
});
```

If your route throws an `HTTPException`, or `app.onError()` answers for it, `c.res` is that answer.

Put such a limit at the route, and not in front of all of them. If the caller of a route leaves early, the attempt counts as failed unless the route still answers with a success, so nobody can guess for free by leaving. An error is no success.

One function serves all your limits. If your routes show a failure in different ways, look at `c.req` too.

### `refuse`

Your function gets the refusal, with [the fields of a refused `take()`](calls.md#limitstake), and returns your answer. Set `Retry-After` yourself. Only the [`headers`](#headers) that you switched on are added:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { defineLimits, rate, Reason } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
const limiter = honoLimiter(limits, {
  refuse(refused, c) {
    if (refused.reason !== Reason.OVER_LIMIT) return;
    if (refused.retryAfterSeconds) c.header("retry-after", `${refused.retryAfterSeconds}`);
    return c.json({ error: "slow_down", limit: refused.limit }, 429);
  },
});
```

When your function returns nothing, Limitwell's own answer goes out. So this one leaves the rarer [reasons](calls.md#reasons) to Limitwell, such as a request that can never pass, which needs another status than 429.

It may be `async`. If it throws, the error goes to your `app.onError()`, and the caller stays refused.

### `headers`

`true` sends `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. For the coming standard, import `HeaderStyle`. A list sends both:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
import { HeaderStyle, honoLimiter } from "@limitwell/hono";

const limiter = honoLimiter(limits, {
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

[They work as on Fastify](fastify.md#headers), which also says what they leave out, such as failed attempts.

## `limiter()`

```js
limiter(who, options?);
```

Makes a middleware. In `app.use()` it limits everything below it, and at a route that route alone.

```ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
const limiter = honoLimiter(limits);

const byAddress = (c: Context) => addressKey(getConnInfo(c).remote.address);

const app = new Hono();
app.post("/invite", limiter({ invites: byAddress }), (c) => c.text("invited"));
```

| Argument  | Type   | What it is                                                     |
| --------- | ------ | -------------------------------------------------------------- |
| `who`     | object | A function for each limit, which names the caller of a request |
| `options` | object | See below                                                      |

| Option              | Type                                 | Default        | What it does                                             |
| ------------------- | ------------------------------------ | -------------- | -------------------------------------------------------- |
| `cost`              | object, or a function of the request | 1 of each unit | Says what a request costs, such as `{ tokens: 500 }`     |
| `runWhenCallerLeft` | `boolean`                            | false          | Goes on also if the caller has left, as a webhook should |

If a function returns nothing, such as `undefined`, the request counts by its address, and your log says [`CALLER_MISSING`](notices.md#caller-missing). To leave a limit out for some requests, return [`skip`](settings.md#everyone-and-skip).

These functions answer at once, so they can't be `async`. Whatever takes time, such as finding the user, belongs into a middleware above. For the body, that is [a validator](../frameworks/hono.md#a-caller-from-the-body).

If a request meets the same limit more than once, it counts once for the same caller. A `cost` of a later line comes on top of the earlier one, and `setCost` replaces both.

Estimate a cost that you don't know yet, and correct it in the route:

<!-- ts
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { defineLimits, rate } from "limitwell";
const app = new Hono();
declare function byAddress(c: Context): string;
declare function askModel(question: string): Promise<{ text: string; tokens: number }>;
-->
```ts
const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const limiter = honoLimiter(limits);

const tokens = limiter({ tokens: byAddress }, { cost: { tokens: 2_000 } });

app.post("/ask", tokens, async (c) => {
  const { question } = await c.req.json<{ question?: unknown }>();
  const reply = await askModel(String(question));
  limiter.held(c)?.setCost({ tokens: reply.tokens });
  return c.text(reply.text);
});
```

Name at least one limit, or you get a [`LimitError`](notices.md#mistakes-at-the-start) when your app starts.

## `limiter.held()`

```js
limiter.held(c);
```

Gives you what a request holds, in its route.

```ts
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });
const limiter = honoLimiter(limits);

const byAddress = (c: Context) => addressKey(getConnInfo(c).remote.address);

const app = new Hono();
app.get("/export", limiter({ exports: byAddress }), (c) => {
  const signal = limiter.held(c)?.signal;
  return c.json({ willStop: signal !== undefined });
});
```

| Argument | Type   | What it is                |
| -------- | ------ | ------------------------- |
| `c`      | object | The context of your route |

Returns [what you hold](calls.md#what-you-hold), without `end`, for all limits that the request has met. It's `undefined` if it has met none.

A limit on failures is over when your route has answered. If a stream has only such a limit, look at `c.req.raw.signal` within it.
