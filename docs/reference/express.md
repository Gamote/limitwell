# Express package

Everything in [`@limitwell/express`](https://www.npmjs.com/package/@limitwell/express), by name. [The page about Express](../frameworks/express.md) shows how to use it.

## `expressLimits()`

```js
expressLimits(limits, options?);
```

Connects your limits to an Express app.

```ts
import { expressLimits } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
const protect = expressLimits(limits, { headers: true });

const app = express();
app.use(protect({ perVisitor: (req) => addressKey(req.ip) }));
```

| Argument  | Type   | What it is                                                |
| --------- | ------ | --------------------------------------------------------- |
| `limits`  | object | What [`defineLimits()`](settings.md#definelimits) returns |
| `options` | object | See below                                                 |

| Option                          | Type                                           | Default                        | What it does                                                 |
| ------------------------------- | ---------------------------------------------- | ------------------------------ | ------------------------------------------------------------ |
| [`failed`](#failed)             | `(req, res) => boolean`                        | required if you limit failures | Says whether a request failed, after your route has answered |
| [`refuse`](#refuse)             | `(refused, req, res) => void \| Promise<void>` | Limitwell's own answer         | Sends your own answer to a refused caller                    |
| [`headers`](fastify.md#headers) | `boolean`, `HeaderStyle` or `HeaderStyle[]`    | `false`                        | Tells callers with every answer how much they have left      |
| `problemDetails`                | `boolean`                                      | `false`                        | Writes a refusal in the standard format for errors, RFC 9457 |

Returns [`protect()`](#protect), which makes a middleware out of the limits that you name.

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
import { expressLimits } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, failures } from "limitwell";

const limits = defineLimits({ codes: failures(5, { minutes: 15 }) });
const protect = expressLimits(limits, { failed: (req, res) => res.statusCode === 401 });

const app = express();
app.post("/code", express.json(), protect({ codes: (req) => addressKey(req.ip) }), (req, res) => {
  const { code }: { code?: unknown } = req.body ?? {};
  if (code === "123456") res.send("welcome");
  else res.status(401).send("Wrong code");
});
```

Put such a limit at the route, and not in front of all of them. There, an attempt whose caller leaves before you answer counts as failed, so that nobody can guess for free by leaving early. Check the code before you send your answer, since `failed` judges the one that went out.

### `refuse`

Your function gets the refusal, with [the fields of a refused `take()`](calls.md#limitstake). Set `Retry-After` yourself. Only the [`headers`](fastify.md#headers) that you switched on are added to what you send:

<!-- ts
import { expressLimits } from "@limitwell/express";
import { defineLimits, rate, Reason } from "limitwell";
export { protect };
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
const protect = expressLimits(limits, {
  refuse(refused, req, res) {
    if (refused.reason !== Reason.OVER_LIMIT) return;
    if (refused.retryAfterSeconds) res.set("retry-after", `${refused.retryAfterSeconds}`);
    res.status(429).json({ error: "slow_down", limit: refused.limit });
  },
});
```

When your function sends nothing, Limitwell's own answer goes out. So this one leaves the rarer [reasons](calls.md#reasons) to Limitwell, such as a request that can never pass, which needs another status than 429. If it throws, the error goes to your error handler.

## `protect()`

```js
protect(who, options?);
```

Makes a middleware. In `app.use()` it limits everything below it, and at a route that route alone.

```ts
import { expressLimits } from "@limitwell/express";
import express from "express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
const protect = expressLimits(limits);

const app = express();
app.post("/invite", protect({ invites: (req) => addressKey(req.ip) }), (req, res) => {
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

If a request meets the same limit more than once, it counts once for the same caller. A `cost` of a later line comes on top of the earlier one.

A `cost` that reads the body needs `express.json()` above it. If the caller of a webhook leaves before all of its body is there, `express.json()` ends the request, and your route doesn't run.

Name at least one limit, or you get a [`LimitError`](notices.md#mistakes-at-the-start) when your app starts.

## `protect.held()`

```js
protect.held(req);
```

Gives you what a request holds, in its route.

```ts
import { expressLimits } from "@limitwell/express";
import express from "express";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });
const protect = expressLimits(limits);

const app = express();
app.get("/export", protect({ exports: (req) => addressKey(req.ip) }), (req, res) => {
  const signal = protect.held(req)?.signal;
  res.json({ willStop: signal !== undefined });
});
```

| Argument | Type   | What it is                |
| -------- | ------ | ------------------------- |
| `req`    | object | The request of your route |

Returns [what you hold](calls.md#what-you-hold), without `end`, for all limits that the request has met. It's `undefined` if it has met none.
