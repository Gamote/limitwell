# Express package

Everything in [`@limitwell/express`](https://www.npmjs.com/package/@limitwell/express), by name. [The page about Express](../frameworks/express.md) shows how to use it.

## `expressLimiter()`

```js
expressLimiter(limits, options?);
```

Makes a limiter out of your limits. The limiter makes the middleware that stands in front of your routes.

```ts
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
const limiter = expressLimiter(limits, { headers: true });

const app = express();
app.use(limiter({ perVisitor: (req) => addressKey(req.ip) }));
```

| Argument  | Type   | What it is                                                |
| --------- | ------ | --------------------------------------------------------- |
| `limits`  | object | What [`defineLimits()`](settings.md#definelimits) returns |
| `options` | object | See below                                                 |

| Option                | Type                                        | Default                        | What it does                                                 |
| --------------------- | ------------------------------------------- | ------------------------------ | ------------------------------------------------------------ |
| [`failed`](#failed)   | `(req, res) => boolean`                     | required if you limit failures | Says whether a request failed, after your route has answered |
| [`refuse`](#refuse)   | `(refused, req, res) => unknown`            | Limitwell's own answer         | Sends your own answer to a refused caller                    |
| [`headers`](#headers) | `boolean`, `HeaderStyle` or `HeaderStyle[]` | `false`                        | Tells callers with every answer how much they have left      |
| `problemDetails`      | `boolean`                                   | `false`                        | Writes a refusal in the standard format for errors, RFC 9457 |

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

### `failed`

Your function looks at the answer that went out, and says whether the attempt failed:

```ts
import { expressLimiter } from "@limitwell/express";
import express, { type Request } from "express";
import { addressKey, defineLimits, failures } from "limitwell";

const limits = defineLimits({ codes: failures(5, { minutes: 15 }) });
const limiter = expressLimiter(limits, { failed: (req, res) => res.statusCode === 401 });

const byAddress = (req: Request) => addressKey(req.ip, { ipv6Prefix: 56 });

const app = express();
app.post("/code", express.json(), limiter({ codes: byAddress }), (req, res) => {
  const { code }: { code?: unknown } = req.body ?? {};
  if (code === "123456") res.send("welcome");
  else res.status(401).send("Wrong code");
});
```

Put such a limit at the route, and not in front of all of them. If the caller of a route leaves early, the attempt counts as failed unless the route still answers with a success, so nobody can guess for free by leaving. An error or an empty `res.end()` is no success. Check the code before you send your answer, since `failed` judges the one that went out.

One function serves all your limits. If your routes show a failure in different ways, look at `req` too.

### `refuse`

Your function gets the refusal, with [the fields of a refused `take()`](calls.md#limitstake). Set `Retry-After` yourself. Only the [`headers`](#headers) that you switched on are added to what you send:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import { defineLimits, rate, Reason } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
const limiter = expressLimiter(limits, {
  refuse(refused, req, res) {
    if (refused.reason !== Reason.OVER_LIMIT) return;
    if (refused.retryAfterSeconds) res.set("retry-after", `${refused.retryAfterSeconds}`);
    res.status(429).json({ error: "slow_down", limit: refused.limit });
  },
});
```

When your function sends nothing, Limitwell's own answer goes out. So this one leaves the rarer [reasons](calls.md#reasons) to Limitwell, such as a request that can never pass, which needs another status than 429. `res.render` and `res.sendFile` count as an answer. If yours comes later in another way, return a promise, or Limitwell's own goes out first. If your function throws, the error goes to your error handler.

### `headers`

`true` sends `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. For the coming standard, import `HeaderStyle`. A list sends both:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { limiter };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
import { expressLimiter, HeaderStyle } from "@limitwell/express";

const limiter = expressLimiter(limits, {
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
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
const limiter = expressLimiter(limits);

const app = express();
app.post("/invite", limiter({ invites: (req) => addressKey(req.ip) }), (req, res) => {
  res.send("invited");
});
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

If a request meets the same limit more than once, it counts once for the same caller. A `cost` of a later line comes on top of the earlier one, and `setCost` replaces both.

Estimate a cost that you don't know yet, and correct it in the route:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";
const app = express();
declare function askModel(question: string): Promise<{ text: string; tokens: number }>;
-->
```ts
const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const limiter = expressLimiter(limits);

const tokens = limiter({ tokens: (req) => addressKey(req.ip) }, { cost: { tokens: 2_000 } });

app.post("/ask", express.json(), tokens, async (req, res) => {
  const { question }: { question?: unknown } = req.body ?? {};
  const reply = await askModel(String(question));
  limiter.held(req)?.setCost({ tokens: reply.tokens });
  res.send(reply.text);
});
```

A `cost` that reads the body needs `express.json()` above it. If the caller of a webhook leaves before all of its body is there, `express.json()` ends the request, and your route doesn't run.

Name at least one limit, or you get a [`LimitError`](notices.md#mistakes-at-the-start) when your app starts.

## `limiter.held()`

```js
limiter.held(req);
```

Gives you what a request holds, in its route.

```ts
import { expressLimiter } from "@limitwell/express";
import express from "express";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });
const limiter = expressLimiter(limits);

const app = express();
app.get("/export", limiter({ exports: (req) => addressKey(req.ip) }), (req, res) => {
  const signal = limiter.held(req)?.signal;
  res.json({ willStop: signal !== undefined });
});
```

| Argument | Type   | What it is                |
| -------- | ------ | ------------------------- |
| `req`    | object | The request of your route |

Returns [what you hold](calls.md#what-you-hold), without `end`, for all limits that the request has met. It's `undefined` if it has met none.
