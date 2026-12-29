# Fastify package

Everything in [`@limitwell/fastify`](https://www.npmjs.com/package/@limitwell/fastify), by name. [The page about Fastify](../frameworks/fastify.md) shows how to use it.

## `fastifyLimiter()`

```js
fastifyLimiter(limits, options?);
```

Makes a limiter out of your limits. The limiter is a Fastify plugin, and stands in front of your routes.

```ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
const limiter = fastifyLimiter(limits, { headers: true });

const app = Fastify();
await app.register(limiter, { perVisitor: (request) => addressKey(request.ip) });
```

| Argument  | Type   | What it is                                                |
| --------- | ------ | --------------------------------------------------------- |
| `limits`  | object | What [`defineLimits()`](settings.md#definelimits) returns |
| `options` | object | See below                                                 |

| Option                | Type                                                 | Default                        | What it does                                                   |
| --------------------- | ---------------------------------------------------- | ------------------------------ | -------------------------------------------------------------- |
| `failed`              | `(request, reply) => boolean`                        | required if you limit failures | Says whether a request failed, after your handler has answered |
| [`refuse`](#refuse)   | `(refused, request, reply) => void \| Promise<void>` | Limitwell's own answer         | Sends your own answer to a refused caller                      |
| [`headers`](#headers) | `boolean`, `HeaderStyle` or `HeaderStyle[]`          | `false`                        | Tells callers with every answer how much they have left        |
| `problemDetails`      | `boolean`                                            | `false`                        | Writes a refusal in the standard format for errors, RFC 9457   |

Returns the limiter. When you register it, you name a caller for each limit that holds on every route. For single routes it has [`limiter.route()`](#limiterroute), [`limiter.skip`](#limiterskip) and [`limiter.held()`](#limiterheld).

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

If you limit failures here, an attempt whose body takes longer than a second gives its place back, so that slow senders don't keep others out. It asks again when the body is there, and is refused if too many wait by then.

Put such a limit on the route itself, with [`limiter.route()`](#limiterroute). With one for all routes, an attempt is free if its caller leaves and your handler throws because of that. Check the password before you send your answer, since `failed` judges the one that went out.

### `refuse`

Your function gets the refusal, with [the fields of a refused `take()`](calls.md#limitstake). Set `Retry-After` yourself. Only the [`headers`](#headers) that you switched on are added to what you send:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import { defineLimits, rate, Reason } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
const limiter = fastifyLimiter(limits, {
  refuse(refused, request, reply) {
    if (refused.reason !== Reason.OVER_LIMIT) return;
    if (refused.retryAfterSeconds) reply.header("retry-after", refused.retryAfterSeconds);
    reply.code(429).send({ error: "slow_down", limit: refused.limit });
  },
});
```

When your function sends nothing, Limitwell's own answer goes out. So this one leaves the rarer [reasons](calls.md#reasons) to Limitwell, such as a request that can never pass, which needs another status than 429.

### `headers`

| Value                               | Headers                                                                                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true` or `HeaderStyle.X_RATELIMIT` | `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`                                                                                |
| `HeaderStyle.DRAFT_12`              | `RateLimit` and `RateLimit-Policy`, as in [draft 12](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/) of the coming standard |
| `false`                             | None                                                                                                                                                |

`X-RateLimit-*` has room for one limit, and shows the one that is closest to its end. `X-RateLimit-Reset` is a number of seconds from now, not a time of day. The draft lists every limit that counts requests.

They say what was left when the request came in, so a later [`setCost`](calls.md#what-you-hold) isn't in them.

They cover rates and quotas, and never failures. So a login doesn't tell anyone how many guesses are left. A limit for [`everyone`](settings.md#everyone-and-skip) stays out too, since it would show how busy your app is. The same goes for a limit that only watches, with `LOG_ONLY`. When a limit that isn't shown refuses a request, the answer doesn't say how much is left, and neither does any answer while your store is away.

For another value than `true`, import `HeaderStyle`. A list sends both:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
import { fastifyLimiter, HeaderStyle } from "@limitwell/fastify";

const limiter = fastifyLimiter(limits, {
  headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
});
```

## `limiter.route()`

```js
limiter.route(who, options?);
```

Adds limits to one route.

```ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
const limiter = fastifyLimiter(limits);

const app = Fastify();
await app.register(limiter);

const invites = limiter.route({ invites: (request) => addressKey(request.ip) });
app.post("/invite", invites, () => "invited");
```

| Argument  | Type   | What it is                                                                  |
| --------- | ------ | --------------------------------------------------------------------------- |
| `who`     | object | A function for each limit of the route, which names the caller of a request |
| `options` | object | See below                                                                   |

| Option              | Type                                 | Default        | What it does                                                 |
| ------------------- | ------------------------------------ | -------------- | ------------------------------------------------------------ |
| `cost`              | object, or a function of the request | 1 of each unit | Says what a request costs, such as `{ tokens: 500 }`         |
| `runWhenCallerLeft` | `boolean`                            | false          | Runs the handler also if the caller has left before it began |

Returns the options for the route. Spread them to add your own: `{ ...invites, schema }`.

If a function returns nothing, such as `undefined`, the request counts by its address, and your log says [`CALLER_MISSING`](notices.md#caller-missing).

The limits that you registered for all routes hold on this one too. To leave one out, name it with a function that returns [`skip`](settings.md#everyone-and-skip).

Name at least one limit, or you get a [`LimitError`](notices.md#mistakes-at-the-start) when your app starts. Leave `who` empty only to give an option to the limits for all routes: `limiter.route({}, { cost: { tokens: 500 } })`.

`runWhenCallerLeft` can't bring back a body. If nobody has begun to read it when the caller leaves, it is lost, and the handler doesn't run. So let hooks that take time run at `preHandler`, after the body is there.

A handler that runs after its caller has left can also get half of a body, over HTTP/2 when the request had no `content-length`. So check that the body is whole before you act on it. Checking the signature of a webhook does that.

## `limiter.skip`

The options for a route that is never limited, such as a health check: `app.get("/health", limiter.skip, …)`. The route has to stand below the limiter. Above it your app doesn't start, and the error says what to move.

## `limiter.held()`

```js
limiter.held(request);
```

Gives you what a request holds, in its handler.

```ts
import { fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });
const limiter = fastifyLimiter(limits);

const app = Fastify();
await app.register(limiter, { exports: (request) => addressKey(request.ip) });

app.get("/export", async (request) => {
  const signal = limiter.held(request)?.signal;
  return { willStop: signal !== undefined };
});
```

| Argument  | Type                                                                   | What it is                  |
| --------- | ---------------------------------------------------------------------- | --------------------------- |
| `request` | [`FastifyRequest`](https://fastify.dev/docs/latest/Reference/Request/) | The request of your handler |

Returns [what you hold](calls.md#what-you-hold), without `end`. It's `undefined` on a route without limits.

If you write the answer yourself on [`reply.raw`](https://fastify.dev/docs/latest/Reference/Reply/#raw), call `limiter.held()` before you begin. If you call it only after such an answer has broken off, its `signal` says that the caller has left, even if they haven't.

## `beforeHandler()`

```js
beforeHandler(fn);
```

Checks a limit right before the handler, because its caller comes from the body or from a later hook.

```ts
import { beforeHandler, fastifyLimiter } from "@limitwell/fastify";
import Fastify from "fastify";
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({ perReader: rate(3, { hours: 1 }) });
const limiter = fastifyLimiter(limits);

const app = Fastify();
await app.register(limiter);

const reader = beforeHandler((request) => (request.body as { email: string }).email);

app.post("/newsletter", limiter.route({ perReader: reader }), () => "sent");
```

| Argument | Type             | What it is                                             |
| -------- | ---------------- | ------------------------------------------------------ |
| `fn`     | `(request) => T` | Your function that names the caller, or gives the cost |

Returns the same function, marked.

If a route has several limits, [wrap the functions of all](../frameworks/fastify.md#a-caller-from-the-body), also of one for [`everyone`](settings.md#everyone-and-skip). Otherwise a single user who waits for their own limit can hold every place of the shared one.

When you register the limiter, don't wrap a function that names the address. A request that a later sign-in refuses never gets that far, so nobody would count it.
