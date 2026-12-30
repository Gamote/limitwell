# Settings

You write these once, where your app starts. If a setting can't work, a [`LimitError`](notices.md#mistakes-at-the-start) says so there, and what to write instead.

## `defineLimits()`

```js
defineLimits(limits, options?);
```

Declares your limits by name, and returns the object with all [calls](calls.md).

```ts
import { concurrency, defineLimits, rate } from "limitwell";

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }), exports: concurrency(2) },
  { longestWork: { hours: 1 } },
);
```

| Argument  | Type   | What it is                                       |
| --------- | ------ | ------------------------------------------------ |
| `limits`  | object | Your limits, by names that you choose. See below |
| `options` | object | See below                                        |

| Option                  | Type                          | Default           | What it does                                                                                                                                         |
| ----------------------- | ----------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                 | `Store`                       | memory            | Keeps the counts: [`memory()`](#memory), [`redis()`](redis.md#redis), [`postgres()`](postgres.md#postgres) or [your own](../stores/another-store.md) |
| `name`                  | `string`                      | `"limits"`        | Tells two sets of limits apart, in one store and in the notices                                                                                      |
| `longestWork`           | [`Duration`](#duration)       | `{ minutes: 15 }` | Stops work that runs longer, through its signal, and gives its place back                                                                            |
| `log`                   | `(notice) => void`            | the console       | Receives the [notices](notices.md). When it fails, they go to the console                                                                            |
| `observe`               | `Observer[]`                  | none              | Tells your [observers](metrics.md#observers) about every decision                                                                                    |
| [`override`](#override) | `() => Override \| undefined` | none              | Switches all limits off while your app runs                                                                                                          |

Returns an object with [`take()`](calls.md#limitstake), [`run()`](calls.md#limitsrun), [`hold()`](calls.md#limitshold) and the [other calls](calls.md).

Throws a [`LimitError`](notices.md#mistakes-at-the-start) when a setting can't work, so you find out when your app starts.

Call it once, when your app starts. In memory, every call begins with empty counts.

`longestWork` is looked at every 10 seconds, so work can be stopped, and its place come free, up to 10 seconds later. With a package for your framework, an answer goes on for as long as more of it is sent.

The name of a limit begins with a letter, and holds letters, digits, `_` and `-`. The option `name` has up to 64 of these, and can have a `.` too.

### `override`

Limitwell calls `override` for every request, so return a value that you keep at hand.

| It returns          | What happens                              |
| ------------------- | ----------------------------------------- |
| `undefined`         | All limits work as they are written       |
| `Override.LOG_ONLY` | Every limit counts, and none refuses      |
| `Override.OFF`      | Nothing is counted and nothing is limited |

See also: [Change limits in an emergency](../guides/change-limits-in-an-emergency.md) reads it from outside your app.

## `rate()`

```js
rate(size, period, options?);
```

Limits how many requests a caller can send in a period.

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
});
```

| Argument  | Type                    | What it is                                                                                       |
| --------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| `size`    | [`Size`](#size)         | The most requests in one period, as a number or as [one for each plan](../guides/offer-plans.md) |
| `period`  | [`Duration`](#duration) | Any stretch of time this long, up to 366 days                                                    |
| `options` | object                  | See below                                                                                        |

| Option                            | Type                                        | Default                          | What it does                              |
| --------------------------------- | ------------------------------------------- | -------------------------------- | ----------------------------------------- |
| [`burst`](#burst)                 | `number` or `Burst`                         | none                             | Lets requests through at a steady pace    |
| [`block`](#block)                 | `Block`                                     | none                             | Keeps a caller out for longer             |
| [`counts`](#counts)               | `string`                                    | requests                         | Counts something else, such as `"tokens"` |
| [`overLimit`](#overlimit)         | `OverLimit` or `Wait`                       | `OverLimit.REFUSE`               | Refuses, waits, or only reports           |
| [`whenStoreDown`](#whenstoredown) | `StoreDown` or `{ countInProcess: number }` | `StoreDown.COUNT_IN_PROCESS`     | Decides while the store is away           |
| `fallback`                        | `number`                                    | required if `size` is a function | The size when your function fails         |

Returns a limit for [`defineLimits()`](#definelimits). Use it with [`limits.take()`](calls.md#limitstake), [`limits.run()`](calls.md#limitsrun) or [`limits.hold()`](calls.md#limitshold).

See also: [Limit requests](../limits/rate.md) explains when a request counts again.

## `concurrency()`

```js
concurrency(size, options?);
```

Limits how much work of a caller can run at the same time.

```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});
```

| Argument  | Type            | What it is                                                                             |
| --------- | --------------- | -------------------------------------------------------------------------------------- |
| `size`    | [`Size`](#size) | The most work at once, as a number or as [one for each plan](../guides/offer-plans.md) |
| `options` | object          | See below                                                                              |

| Option                            | Type                                        | Default                          | What it does                              |
| --------------------------------- | ------------------------------------------- | -------------------------------- | ----------------------------------------- |
| [`counts`](#counts)               | `string`                                    | requests                         | Counts something else, such as `"tokens"` |
| [`overLimit`](#overlimit)         | `OverLimit` or `Wait`                       | `OverLimit.REFUSE`               | Refuses, waits, or only reports           |
| [`whenStoreDown`](#whenstoredown) | `StoreDown` or `{ countInProcess: number }` | `StoreDown.COUNT_IN_PROCESS`     | Decides while the store is away           |
| `fallback`                        | `number`                                    | required if `size` is a function | The size when your function fails         |

Returns a limit for [`defineLimits()`](#definelimits). Use it with [`limits.run()`](calls.md#limitsrun) or [`limits.hold()`](calls.md#limitshold), which know when the work ends.

Work counts until it has ended, for up to [`longestWork`](#definelimits).

See also: [Limit slow work](../limits/concurrency.md) shows how to wait for a place, and how to stop early.

## `failures()`

```js
failures(size, period, options?);
```

Limits how many attempts of a caller can fail in a period.

```ts
import { defineLimits, failures } from "limitwell";

const limits = defineLimits({
  wrongPasswords: failures(5, { minutes: 15 }),
});
```

| Argument  | Type                    | What it is                                                                                       |
| --------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| `size`    | [`Size`](#size)         | The most failures in one period, as a number or as [one for each plan](../guides/offer-plans.md) |
| `period`  | [`Duration`](#duration) | Any stretch of time this long, up to 366 days                                                    |
| `options` | object                  | See below                                                                                        |

| Option                            | Type                                        | Default                          | What it does                                                 |
| --------------------------------- | ------------------------------------------- | -------------------------------- | ------------------------------------------------------------ |
| [`block`](#block)                 | `Block`                                     | none                             | Keeps a caller out for longer                                |
| [`burst`](#burst)                 | `number` or `Burst`                         | none                             | Gives tries back one by one                                  |
| [`overLimit`](#overlimit)         | `OverLimit` or `Wait`                       | `{ waitUpTo: { seconds: 2 } }`   | Lets an attempt wait for others that are still being checked |
| [`whenStoreDown`](#whenstoredown) | `StoreDown` or `{ countInProcess: number }` | `StoreDown.COUNT_IN_PROCESS`     | Decides while the store is away                              |
| `fallback`                        | `number`                                    | required if `size` is a function | The size when your function fails                            |

Returns a limit for [`defineLimits()`](#definelimits). Use it with [`limits.run()`](calls.md#limitsrun) or [`limits.hold()`](calls.md#limitshold), which know how the attempt ended.

See also: [Failures](../limits/failures.md) explains what happens when many people sign in at once.

## `quota()`

```js
quota(size, every, options?);
```

Limits what a caller can use in a day, a week, a month or a year of the calendar.

```ts
import { defineLimits, Every, quota } from "limitwell";

const limits = defineLimits({
  perMonth: quota(10_000, Every.MONTH, { timeZone: "Europe/Berlin" }),
});
```

| Argument  | Type            | What it is                                                                              |
| --------- | --------------- | --------------------------------------------------------------------------------------- |
| `size`    | [`Size`](#size) | The most in one period, as a number or as [one for each plan](../guides/offer-plans.md) |
| `every`   | `Every`         | See below                                                                               |
| `options` | object          | See below                                                                               |

| Period        | Begins at midnight |
| ------------- | ------------------ |
| `Every.DAY`   | Of each day        |
| `Every.WEEK`  | On Monday          |
| `Every.MONTH` | On the 1st         |
| `Every.YEAR`  | On January 1st     |

| Option                            | Type                                        | Default                          | What it does                                                                                                                     |
| --------------------------------- | ------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `timeZone`                        | `string`                                    | `"UTC"`                          | Says whose midnight it is, by its name in the [list of time zones](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones) |
| `begins`                          | `(who) => Date \| string`                   | as above                         | Says the day for each caller, see [Begin on a day of each customer](../limits/quota.md#begin-on-a-day-of-each-customer)          |
| [`counts`](#counts)               | `string`                                    | requests                         | Counts something else, such as `"tokens"`                                                                                        |
| [`overLimit`](#overlimit)         | `OverLimit`                                 | `OverLimit.REFUSE`               | Refuses, or only reports                                                                                                         |
| [`whenStoreDown`](#whenstoredown) | `StoreDown` or `{ countInProcess: number }` | `StoreDown.COUNT_IN_PROCESS`     | Decides while the store is away                                                                                                  |
| `fallback`                        | `number`                                    | required if `size` is a function | The size when your function fails                                                                                                |

Returns a limit for [`defineLimits()`](#definelimits). Use it with [`limits.take()`](calls.md#limitstake), [`limits.run()`](calls.md#limitsrun) or [`limits.hold()`](calls.md#limitshold).

`begins` can't stand beside `Every.DAY`, since each day begins at midnight.

A quota can't let requests wait, since room can be weeks away.

See also: [Limit use per month](../limits/quota.md) says when to choose a quota, and when a rate.

## `parseRate()`

```js
parseRate(text, options?);
```

Reads a rate from text, such as a setting in your environment.

```ts
import { defineLimits, parseRate } from "limitwell";

const limits = defineLimits({
  perUser: parseRate(process.env.USER_LIMIT ?? "100/minute"),
});
```

| Argument  | Type     | What it is                                                                     |
| --------- | -------- | ------------------------------------------------------------------------------ |
| `text`    | `string` | Such as `"100/minute"` or `"5/15 minutes"`, in seconds, minutes, hours or days |
| `options` | object   | The options of [`rate()`](#rate)                                               |

Returns the same as [`rate()`](#rate), and throws a [`LimitError`](notices.md#mistakes-at-the-start) if it can't read the text.

## Options in detail

### `overLimit`

Says what happens to a request without room.

| Value                          | What happens                                                           |
| ------------------------------ | ---------------------------------------------------------------------- |
| `OverLimit.REFUSE`             | It's refused at once                                                   |
| `OverLimit.LOG_ONLY`           | It passes, and your log says [`WOULD_REFUSE`](notices.md#would-refuse) |
| `{ waitUpTo: { seconds: 5 } }` | It waits for room, and is refused after that. A day is the most        |

A request can wait at several limits at once, each with a `waitUpTo` of its own. If a limit is still full when its time is over, the request is refused. If it has room by then, the request goes on waiting for the others. It stands in line at one of them at a time, so at another one somebody who came later can get in first. A `rate` also knows when it has room again. If that is after its time, the request is refused at once.

Whoever came first gets in first, also when a large request needs more than is free. Everyone behind it then waits, even if there is room for them, until it gets in, its caller leaves, or its `waitUpTo` is over.

Beside `waitUpTo` you can say how many wait at the same moment, such as `maxWaiting: { perCaller: 3, total: 40 }`. Both can be any whole number from 1. Each process counts on its own, and whoever comes when there are as many is refused with `TOO_MANY_WAITING`.

| In `maxWaiting` | What it counts              | Default for `rate` and `failures` | Default for `concurrency`                   |
| --------------- | --------------------------- | --------------------------------- | ------------------------------------------- |
| `perCaller`     | Requests of one caller      | 100                               | Twice its size, at least 10 and at most 100 |
| `total`         | All that wait at this limit | 1,000                             | 1,000                                       |

With a `perCaller` above 1,000 and no `total`, `total` is the same number.

At a limit for [`everyone`](#everyone-and-skip), all wait in one line:

- The caller is whoever the call names at its other limits. In `{ perUser: "ada", model: everyone }` that is Ada.
- If a call names an address and a user, both together count as one caller. To count by the user alone, write `callerFrom: "perUser"` beside `maxWaiting`. On Fastify and in NestJS, all limits of a request count as one call, also those for all routes.
- Without `perCaller`, one caller can fill the line.
- With `takeTurns: true`, beside `maxWaiting`, callers take turns, one request each. Whoever comes new has their turn in the next round. Without it, they stand in the order in which they came.
- `total` for `concurrency` is twice its size there, at least 10 and at most 1,000, and never less than `perCaller`.
- A request counts from the moment it waits anywhere, also when it waits at `perUser` first.

Those who wait stand in the memory of your server, about 5 KB each. When thousands come or leave at the same moment, your server answers nobody else until all of them are through, which can take a second or more.

If you have thousands of jobs, don't let all of them wait. [Go through the list one by one](../limits/waiting.md#work-through-a-list), or [put them into a job queue](../guides/limit-the-jobs-of-each-customer.md), which also keeps them when your server restarts.

See also: [Let requests wait](../limits/waiting.md).

### `whenStoreDown`

Says what a limit does while your store is away.

| Value                        | What happens                                                               |
| ---------------------------- | -------------------------------------------------------------------------- |
| `StoreDown.COUNT_IN_PROCESS` | Each process counts alone, with the size of the limit                      |
| `{ countInProcess: 25 }`     | Each process counts alone, with this size. It can be one for each plan too |
| `StoreDown.ALLOW`            | Everyone gets through, and nothing is counted                              |
| `StoreDown.REFUSE`           | Nobody gets through                                                        |

See also: [When the store is away](../stores/README.md#when-the-store-is-away) helps you choose.

### `burst`

Gives room back one request at a time, instead of a whole period later. `burst` is how many can come at once after a quiet time.

| Limit                             | At once | In any minute, at most | The next one after |
| --------------------------------- | ------- | ---------------------- | ------------------ |
| `rate(100, { minutes: 1 })`       | 100     | 100                    | 60 seconds         |
| The same with `burst: 20`         | 20      | 119                    | 0.6 seconds        |
| The same with `Burst.WHOLE_LIMIT` | 100     | 199                    | 0.6 seconds        |
| The same with `burst: 1`          | 1       | 100                    | 0.6 seconds        |

`Burst.WHOLE_LIMIT` is as large as the size itself. If the size has one number for each plan, `burst` can have one for each too.

### `block`

Keeps a caller out for longer than the limit does.

| Field  | Type                    | Default           | What it does                                                 |
| ------ | ----------------------- | ----------------- | ------------------------------------------------------------ |
| `for`  | [`Duration`](#duration) | required          | How long a block lasts, at least as long as the period       |
| `upTo` | [`Duration`](#duration) | the same as `for` | Makes each block twice as long as the one before, up to this |

The next block has its first length again when the last one ended longer ago than `upTo` says.

A limit with a block can't have `counts`, and a `rate` with a block can't have `waitUpTo` either. A limit that has one can't be [paused](calls.md#limitspause).

See also: [Block for longer](../limits/blocks.md).

### `counts`

Names what you count, in a word of your own, such as `"tokens"`. Every request then says its [`cost`](calls.md#limitstake) in that unit.

At a `concurrency`, one large request can [make everyone behind it wait](#overlimit). If that is too long for small work, give each kind a limit of its own, such as `videos: concurrency(1)` and `images: concurrency(4)`, and name only that one in the call. The place for a video then stays free while nobody makes one.

See also: [Count tokens or credits](../limits/costs.md).

## `Size`

The size of a limit has one of three forms:

| Form                          | Example                                     | Who gets which number                 |
| ----------------------------- | ------------------------------------------- | ------------------------------------- |
| A number                      | `rate(100, …)`                              | Everyone the same                     |
| One for each plan             | `rate({ free: 100, paid: 1_000 }, …)`       | Each caller that of their `plan`      |
| A function, with a `fallback` | `rate((who: Customer) => who.perMinute, …)` | Each caller what the function returns |

A size is a whole number from 0 to 1,000,000,000,000, and 0 lets nobody through. What your function returns is rounded down, but never to 0.

A caller whose plan isn't listed gets the smallest number above 0, and your log says [`SIZE_UNUSABLE`](notices.md#size-unusable).

When the size of a caller changes, a `quota` and a `concurrency` keep their count. A `rate` and `failures` start at zero if the size at least doubles or halves. With a smaller change they mostly keep it, but not always. When the old size comes back before the period is over, its count is still there.

## `Duration`

A time with its units, such as `{ hours: 1, minutes: 30 }`. The units are `days`, `hours`, `minutes`, `seconds` and `milliseconds`.

## `everyone` and `skip`

In a [call](calls.md), these two take the place of a caller:

| Value      | What it means                       |
| ---------- | ----------------------------------- |
| `everyone` | All callers together have one count |
| `skip`     | This limit isn't for this caller    |

See also: [Everyone, or nobody](../guides/identify-callers.md#everyone-or-nobody) has an example for both.

## `addressKey()`

```js
addressKey(address, options?);
```

Turns an IP address into a caller.

```ts
import { addressKey } from "limitwell";

console.log(addressKey("203.0.113.7")); // ip:203.0.113.7
console.log(addressKey("2001:db8:1:2:3:4:5:6")); // ip:2001:db8:1:2:0:0:0:0/64
```

| Argument  | Type                  | What it is                                                           |
| --------- | --------------------- | -------------------------------------------------------------------- |
| `address` | `string \| undefined` | An IPv4 or IPv6 address, also with a port or as `::ffff:203.0.113.7` |
| `options` | object                | See below                                                            |

| Option       | Type     | Default | What it does                                          |
| ------------ | -------- | ------- | ----------------------------------------------------- |
| `ipv6Prefix` | `number` | `64`    | How many bits of an IPv6 address count, from 1 to 128 |

Returns a `string`. An IPv6 address counts by its network, because one caller has a great many addresses there. A home can have [many networks](../guides/identify-callers.md#users-and-visitors).

Text that is no address always gives the same caller. So nobody gets around a limit by sending nonsense. Your log says so only with a package for your framework.

Throws a [`LimitError`](notices.md#mistakes-at-the-start) for an `ipv6Prefix` that can't work, and never for an address.

See also: [Identify callers](../guides/identify-callers.md#ip-addresses) shows how to find the right address behind a proxy.

## `memory()`

```js
memory(options?);
```

Keeps the counts in the memory of your app. It's the default, and writing it says that you mean it.

```ts
import { defineLimits, memory, rate } from "limitwell";

const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: memory({ maxCallers: 500_000 }) },
);
```

| Argument  | Type   | What it is |
| --------- | ------ | ---------- |
| `options` | object | See below  |

| Option       | Type     | Default | What it does                          |
| ------------ | -------- | ------- | ------------------------------------- |
| `maxCallers` | `number` | 100,000 | How many callers each limit remembers |

Returns a store for [`defineLimits()`](#definelimits).

When more callers come, the count that matters least is forgotten, and your log says [`STORE_FORGETS`](notices.md#store-forgets).

At a limit of 100 a minute, a caller takes 300 to 1,200 bytes, the more the more requests they send. So 100,000 of them need up to 120 MB. With a [`burst`](#burst) of 20, it's about 220 bytes.

See also: [Choose a store](../stores/README.md).
