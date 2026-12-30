# Calls

[`defineLimits()`](settings.md#definelimits) returns an object with these functions:

| Call                                 | What it does                                      | For which limits            |
| ------------------------------------ | ------------------------------------------------- | --------------------------- |
| [`limits.take()`](#limitstake)       | Checks the limits, and counts the request         | `rate`, `quota`             |
| [`limits.run()`](#limitsrun)         | Checks the limits, and does your work             | All                         |
| [`limits.hold()`](#limitshold)       | Checks the limits, for work that you end yourself | All                         |
| [`limits.pause()`](#limitspause)     | Lets nobody through for a while                   | `rate` without a `block`    |
| [`limits.inspect()`](#limitsinspect) | Says what is left, and counts nothing             | All                         |
| [`limits.reset()`](#limitsreset)     | Forgets what a caller has used                    | `rate`, `failures`, `quota` |
| [`limits.explain()`](#limitsexplain) | Describes your limits in plain words              | All                         |
| [`limits.close()`](#limitsclose)     | Ends everything before your app stops             | All                         |

## `limits.take()`

```js
await limits.take(who, options?);
```

Checks whether a request can go ahead, and counts it if so.

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) });

const answer = await limits.take({ perUser: "ada" });

if (answer.ok)
  console.log(answer.limits.perUser?.left); // 99
else console.log(answer.reason, answer.retryAfterSeconds);
```

| Argument         | Type          | What it is                                                                                                |
| ---------------- | ------------- | --------------------------------------------------------------------------------------------------------- |
| `who`            | object        | The [caller](#callers) for each limit, by its name                                                        |
| `options.cost`   | object        | What the request costs, such as `{ tokens: 500 }`. Required if a limit has [`counts`](settings.md#counts) |
| `options.signal` | `AbortSignal` | Tells Limitwell that the caller has left, which ends a wait                                               |

Returns an answer. Check `ok` first:

| Field               | Type                      | When            | What it is                                                             |
| ------------------- | ------------------------- | --------------- | ---------------------------------------------------------------------- |
| `ok`                | `boolean`                 | always          | Whether the request can go ahead                                       |
| `limits`            | [`States`](#what-is-left) | always          | What is left, for each limit by its name                               |
| `reason`            | [`Reason`](#reasons)      | `ok` is `false` | Why not                                                                |
| `limit`             | `string`                  | `ok` is `false` | The limit that refused, if one did                                     |
| `canRetry`          | `boolean`                 | `ok` is `false` | Whether the same request can pass later                                |
| `retryAfterSeconds` | `number`                  | `ok` is `false` | When to try again, for a `Retry-After` header. Missing if nobody knows |
| `retryAfterMs`      | `number`                  | `ok` is `false` | The exact time, for your own code                                      |

A refused request counts at none of its limits. If several refuse, `limit` is the one with the longest wait.

`retryAfterSeconds` is `retryAfterMs` in whole seconds, rounded up, and then up to a fifth longer, so that callers don't all come back at once. That adds a minute at most, and up to a second when the wait is short.

See also: [Use several limits](../limits/several-limits.md) in one call.

## `limits.run()`

```js
await limits.run(who, work, options?);
```

Does your work if every limit has room, and gives the place back when the work ends.

```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });

const answer = await limits.run({ exports: "ada" }, async () => "the export");

if (answer.ok) console.log(answer.value);
else console.log(answer.reason);
```

| Argument         | Type                        | What it is                                                                                             |
| ---------------- | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `who`            | object                      | The [caller](#callers) for each limit, by its name                                                     |
| `work`           | `(held) => T`               | Your function. It gets [what it holds](#what-you-hold), such as a `signal`                             |
| `options.failed` | `(value, error) => boolean` | Whether the attempt failed. Required if one of the limits is [`failures()`](settings.md#failures)      |
| `options.cost`   | object                      | What the work costs, such as `{ tokens: 500 }`. Required if a limit has [`counts`](settings.md#counts) |
| `options.signal` | `AbortSignal`               | Tells Limitwell that the caller has left. That ends a wait, and aborts the signal of the work          |

Returns an answer. Check `ok` first:

| Field    | Type                       | What it is                               |
| -------- | -------------------------- | ---------------------------------------- |
| `ok`     | `true`                     | The work was done                        |
| `limits` | [`States`](#what-is-left)  | What is left, for each limit by its name |
| `value`  | what your function returns | The result of the work                   |

If `ok` is `false`, it has the fields of a refused [`take()`](#limitstake).

If your function throws, the place is given back and `run` throws the same error. A refusal is never thrown.

`failed` gets what your function returned. If it threw, the first argument is `undefined` and the second is the error.

The work ends when your function returns, or when its promise does. A stream goes on after that, so [return a promise that ends with the stream](../limits/concurrency.md#work-that-ends-somewhere-else).

See also: [Limit slow work](../limits/concurrency.md) and [Limit failed attempts](../limits/failures.md).

## `limits.hold()`

```js
await limits.hold(who, options?);
```

Takes a place for work that ends somewhere else, such as a stream or a connection.

```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ streams: concurrency(2) });

const held = await limits.hold({ streams: "ada" });

if (held.ok) {
  try {
    console.log("streaming");
  } finally {
    await held.end();
  }
}
```

| Argument         | Type          | What it is                                                                                             |
| ---------------- | ------------- | ------------------------------------------------------------------------------------------------------ |
| `who`            | object        | The [caller](#callers) for each limit, by its name                                                     |
| `options.cost`   | object        | What the work costs, such as `{ tokens: 500 }`. Required if a limit has [`counts`](settings.md#counts) |
| `options.signal` | `AbortSignal` | Tells Limitwell that the caller has left. That ends a wait, and aborts the signal of the work          |

Returns [what you hold](#what-you-hold), and `end()`. If `ok` is `false`, it has the fields of a refused [`take()`](#limitstake).

Call `end()` on every way out of your code, also after an error. Only the first call counts, and it never throws. With a limit on failures, say how the attempt went: `end({ failed: false })`.

If your TypeScript or Node supports `await using`, the end of the block ends the work too: `await using work = held`. An attempt counts as failed then, unless you have called `end` before.

See also: [Work that ends somewhere else](../limits/concurrency.md#work-that-ends-somewhere-else).

## `limits.pause()`

```js
await limits.pause(who, time);
```

Lets nobody through for a while, such as when an API that you call has answered with 429.

```ts
import { defineLimits, everyone, rate } from "limitwell";

const limits = defineLimits({ orders: rate(500, { minutes: 1 }) });

await limits.pause({ orders: everyone }, { seconds: 30 });
```

| Argument | Type                               | What it is                                         |
| -------- | ---------------------------------- | -------------------------------------------------- |
| `who`    | object                             | The [caller](#callers) for each limit, by its name |
| `time`   | [`Duration`](settings.md#duration) | How long, up to a day                              |

Returns nothing. The pause holds for all your servers. After it, room comes back one request at a time, also without a `burst`.

While the store is away, the pause holds in this process only. The others follow as soon as the store is back. Until it has heard of the pause, which takes a moment, requests get through.

See also: [Call another API](../guides/call-another-api.md#when-they-answer-429).

## `limits.inspect()`

```js
await limits.inspect(who);
```

Says what a caller has left, and counts nothing.

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) });

const { perUser } = await limits.inspect({ perUser: "ada" });

console.log(perUser?.left); // 100
```

| Argument | Type   | What it is                                         |
| -------- | ------ | -------------------------------------------------- |
| `who`    | object | The [caller](#callers) for each limit, by its name |

Returns [what is left](#what-is-left), for each limit by its name. Throws a [`StoreDownError`](#errors) while the store is away.

Show the result to people, but don't decide by it. Another request can take the last place in between, and those who wait aren't counted.

## `limits.reset()`

```js
await limits.reset(who);
```

Forgets what a caller has used, and ends a block.

```ts
import { defineLimits, failures } from "limitwell";

const limits = defineLimits({ wrongCodes: failures(5, { minutes: 15 }) });

const hadCount = await limits.reset({ wrongCodes: "ada" });

console.log(hadCount); // false
```

| Argument | Type   | What it is                                         |
| -------- | ------ | -------------------------------------------------- |
| `who`    | object | The [caller](#callers) for each limit, by its name |

Returns a `boolean`: whether there was anything to forget. Throws a [`StoreDownError`](#errors) while the store is away.

Other servers can go on refusing the caller for up to a second. Work that is running stays counted. If your limit has plans, pass the plan that the caller has now: what they used under another one can stay until its period is over.

See also: [Let someone back in](../guides/let-someone-back-in.md).

## `limits.explain()`

```js
limits.explain();
```

Describes your limits in plain words, with everything that you left at its default.

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) });

console.log(limits.explain());
```

```text
limits: 1 limit, counted in the memory of this process

perUser   100 requests a minute for each caller, never more in any minute
          Over it: refused (default)
```

With the packages for [Fastify](fastify.md) and [NestJS](nestjs.md), it also lists your routes with their limits, once your app is ready. The last line, such as `everything else   perUser`, is for those that it can't name, like a route above the limiter on Fastify.

Returns a `string`. The wording can change, so read it yourself and don't let a program read it.

## `limits.close()`

```js
await limits.close(options);
```

Refuses new requests, ends every wait, and gives running work some time to end.

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) });

await limits.close({ within: { seconds: 10 } });
```

| Argument         | Type                               | What it is                                                        |
| ---------------- | ---------------------------------- | ----------------------------------------------------------------- |
| `options.within` | [`Duration`](settings.md#duration) | How long running work gets, up to a day. `{ seconds: 0 }` is none |

Returns nothing. Work that still runs after that is told to stop by its `signal`, and its place is given back.

If your store is away or slow, `close` may use up to two seconds of that time to tell it which work has ended and what it cost. Otherwise places could stay taken for half a minute, and a cost could stay at its estimate.

`close` knows only the work of `run` and `hold`, and routes with a limit on slow work, if you use a package for your framework. A request that you let in with `take` can still be running, so close your server first.

See also: [Stop without breaking off work](../guides/go-to-production.md#stop-without-breaking-off-work).

## Callers

A caller is text or a number, such as a user ID. `42` and `"42"` are the same caller. A limit that you don't name isn't checked. Name at least one, or you get a `LimitError`; only `inspect({})` answers with an empty object.

If the size of a limit depends on the caller, pass an object with an `id` and what the size needs: `{ id: "ada", plan: "free" }`.

[`everyone` and `skip`](settings.md#everyone-and-skip) can take the place of a caller.

## What you hold

`run` gives this to your function, and `hold` returns it:

| Field     | Type                        | What it is                                                        |
| --------- | --------------------------- | ----------------------------------------------------------------- |
| `ok`      | `true`                      | The work was let in                                               |
| `limits`  | [`States`](#what-is-left)   | What is left, for each limit by its name                          |
| `signal`  | `AbortSignal`               | Tells your work to stop                                           |
| `setCost` | `(real) => void`            | Says what it really cost, such as `held.setCost({ tokens: 812 })` |
| `end`     | `(result) => Promise<void>` | Ends the work. Only from `hold`                                   |

`signal` aborts when the caller has left, when the work runs longer than [`longestWork`](settings.md#definelimits), and when `close` has waited long enough.

You can call `setCost` as often as you like, and the last call counts. Until the work ends, the estimate stays counted.

## What is left

`answer.limits` has an entry for each limit, by its name:

| Field         | Type     | What it is                                                                                             |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `size`        | `number` | The most that the limit holds at once: its size, or its `burst`                                        |
| `left`        | `number` | How much more the caller can do now                                                                    |
| `fullAgainMs` | `number` | The time until all of it is there again. Missing for `concurrency`, and in a refusal while others wait |

A limit that was skipped, decided without the store, or never asked because the request was refused before, has no entry. So write `answer.limits.perUser?.left`.

## Reasons

| `answer.reason`           | What was in the way                                | A fitting status             |
| ------------------------- | -------------------------------------------------- | ---------------------------- |
| `Reason.OVER_LIMIT`       | The limit has no room                              | 429                          |
| `Reason.TOO_MANY_WAITING` | Too many requests wait at this limit already       | 429                          |
| `Reason.NEVER_FITS`       | The request costs more than the limit can hold     | 413, or 403 if the size is 0 |
| `Reason.BAD_COST`         | The cost isn't a number, or is below 0             | 400                          |
| `Reason.STORE_DOWN`       | The store is away, and the limit refuses meanwhile | 503                          |
| `Reason.CLOSING`          | Your app is about to stop                          | 503                          |
| `Reason.CALLER_LEFT`      | The caller left before there was an answer         | None, since nobody is there  |

The same request can never pass after `NEVER_FITS` or `BAD_COST`, so `canRetry` is `false` there.

Treat a reason that you don't know like `OVER_LIMIT`, because the list can grow.

## Errors

A refusal is never thrown, and neither is a problem with your store. Only these are:

| What happens                                                                                   | What you get       |
| ---------------------------------------------------------------------------------------------- | ------------------ |
| Your own function in `run` throws                                                              | The same error     |
| You call `inspect` or `reset` while the store is away                                          | A `StoreDownError` |
| You name no limit, one that doesn't exist, or one that can't do it                             | A `LimitError`     |
| You write an option that doesn't exist, or a cost whose unit is missing or counted by no limit | A `LimitError`     |

TypeScript finds nearly all mistakes of the last two kinds before your app runs. The `cause` of a `StoreDownError` is the error of your store's client.

## For packages that connect a framework

With `import { adapterOf } from "limitwell/adapter"`, a package can use your limits for a framework: `adapterOf(limits)` gives it what it needs. You don't need it in an app. If you write such a package, start from the comments on the type `Adapter`. It can change with a new version of Limitwell, so run your tests again after each update.
