# Notices

When something needs your attention, Limitwell writes a sentence to your log. It says what happened, and what to do about it:

```text
limitwell ANSWER_NOT_READ at "perUser": nobody looked at `ok` in the answer of take(), so nothing is limited. Write `if (!answer.ok) return ...`, or `void answer.ok` if you only count
```

If your limits have a [`name`](settings.md#definelimits), it stands there too: `at "perUser" in "login"`.

Each kind is written as soon as Limitwell is sure, and then at most once an hour for the same limit and route. For `ANSWER_NOT_READ` that takes 10 to 20 seconds, and for `NOT_USED` up to ten minutes. When a notice comes again, the end of the line says how often it has happened since: `(99 times since the last line)`. When your store or `override` changes back and forth, the last line about it is true after a minute at most. Find the code here:

| Your store and your settings                    | Callers and requests                                            | Work and switches                         |
| ----------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------- |
| [`STORE_DOWN`](#store-down)                     | [`ANSWER_NOT_READ`](#answer-not-read)                           | [`WORK_TOO_LONG`](#work-too-long)         |
| [`STORE_BACK`](#store-back)                     | [`CALLER_MISSING`](#caller-missing)                             | [`WORK_END_NOT_SEEN`](#work-end-not-seen) |
| [`STORE_FORGETS`](#store-forgets)               | [`CALLER_IS_RAW_IPV6`](#caller-is-raw-ipv6)                     | [`WOULD_REFUSE`](#would-refuse)           |
| [`MEMORY_IN_PRODUCTION`](#memory-in-production) | [`CALLER_KNOWN_LATER`](#caller-known-later)                     | [`PAUSED`](#paused)                       |
| [`SIZE_UNUSABLE`](#size-unusable)               | [`PROXY_NOT_TRUSTED`](#proxy-not-trusted)                       | [`OVERRIDDEN`](#overridden)               |
| [`BEGINS_UNUSABLE`](#begins-unusable)           | [`FRAMEWORK_TRUSTS_EVERY_PROXY`](#framework-trusts-every-proxy) | [`CALLBACK_FAILED`](#callback-failed)     |
| [`NOT_USED`](#not-used)                         | [`COST_UNUSABLE`](#cost-unusable)                               |                                           |
|                                                 | [`NEVER_FITS`](#never-fits)                                     |                                           |
|                                                 | [`FAILURE_NOT_LIMITED`](#failure-not-limited)                   |                                           |
|                                                 | [`FAILURE_NOT_SEEN`](#failure-not-seen)                         |                                           |
|                                                 | [`CALLER_UNCLEAR`](#caller-unclear)                             |                                           |
|                                                 | [`CALLER_FILLS_LINE`](#caller-fills-line)                       |                                           |

An error when your app starts is something else. See [Mistakes at the start](#mistakes-at-the-start).

## Your store and your settings

### `STORE_DOWN` <a name="store-down"></a>

Your store doesn't answer, so each limit does what its [`whenStoreDown`](settings.md#whenstoredown) says. By default, each process counts alone.

Look at the store, and at the network between it and your app. The message ends with the error of your store's client, and with the cause of that error. When it says "No answer within 500 ms", the store may only be slow or far away: give it more time with the `deadline` of [`redis()`](redis.md#redis) or [`postgres()`](postgres.md#postgres). When your app learns the reason later, such as that there is no connection, a second line names it.

If the store is well again and `STORE_BACK` doesn't come, your client may still wait on a dead connection. The settings for your client end that, for [Redis](../stores/redis.md) and for [Postgres](../stores/postgres.md).

### `STORE_BACK` <a name="store-back"></a>

The store answers again, and all limits count there. There is nothing to do.

### `STORE_FORGETS` <a name="store-forgets"></a>

The store has lost counts, or can lose them. Those callers begin at zero.

| The message says that                         | What to do                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Redis drops keys when its memory is full      | [Set `maxmemory-policy` to `noeviction`](../stores/redis.md#set-up-redis)          |
| Redis came back without its counts            | [Let it keep its data on disk](../stores/redis.md#set-up-redis)                    |
| The place of work, or of an attempt, was lost | Check whether Redis was restarted, a replica took over, or its clock was set ahead |
| The store is away, and too many callers came  | Bring it back                                                                      |
| The memory store is full                      | Raise [`maxCallers`](settings.md#memory), or [share a store](../stores/README.md)  |

Limitwell looks for lost counts after Redis was away or was restarted. After a `FLUSHALL`, your log names the lost places of open work and of attempts at first. It names the lost counts only after the next time that Redis was away.

### `MEMORY_IN_PRODUCTION` <a name="memory-in-production"></a>

You chose no store, so the counts are in the memory of your app. You see this only if `NODE_ENV` is `production`.

If it runs as several processes, [share a store](../stores/README.md). If one process is all there is, write [`store: memory()`](settings.md#memory), and the notice is gone.

On Cloudflare Workers you always see it, since many copies of your app run there and each counts alone. Use [Cloudflare's own limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) there.

### `SIZE_UNUSABLE` <a name="size-unusable"></a>

Limitwell couldn't find out the size of a limit for a caller.

- If their plan isn't listed, the smallest number above 0 holds. Add the plan
- If your function threw or returned no number, the `fallback` holds. Correct the function. One that is `async` returns a promise, so [load the number before](../guides/offer-plans.md#a-number-for-each-customer)

### `BEGINS_UNUSABLE` <a name="begins-unusable"></a>

The function that says [on which day a quota begins](../limits/quota.md#begin-on-a-day-of-each-customer) threw, or returned no day that Limitwell can use. Until you correct it, that caller's quota begins as it does without `begins`: a month on the 1st, a week on Monday, and a year on January 1st.

- Return a `Date`, or a text such as `"2026-01-31"`. A time needs its offset, as in `"2026-01-31T10:00:00Z"`, and a day before 1971 has to be a text without a time
- If the message names a day in 1970, your date was made from seconds, which have to be multiplied by 1000, or from an empty field
- If a customer has no such day, return the one that counts for them

### `NOT_USED` <a name="not-used"></a>

Something that you declared does nothing.

| The message says that                         | What to do                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| No route has this limit, and nobody checks it | Use it, or remove it                                                                       |
| The limiter didn't see your routes            | Register it [above them, with `await`](../frameworks/fastify.md#the-order-of-your-plugins) |
| `refuse` didn't send its answer               | Send it there, such as with `reply.send(…)` or `res.send(…)`                               |
| `@Limit()` stands at a job or a message       | Write [`limits.run()`](../frameworks/nestjs.md#jobs-messages-and-websockets) there         |
| NestJS asks no guards for a field of a type   | Switch them on with [`fieldResolverEnhancers`](../frameworks/nestjs.md#graphql)            |
| No limit of a route counts its cost           | Add a limit that [`counts`](settings.md#counts) this unit, or leave the `cost` out         |

## Callers and requests

### `ANSWER_NOT_READ` <a name="answer-not-read"></a>

Your code called `take` and never looked at `ok`, so nothing is limited. `if (await limits.take(…))` is always true, because an answer is an object. Write this instead:

```js
const answer = await limits.take({ perUser: "ada" });
if (!answer.ok) return;
```

If you only want to count, write `void answer.ok`.

If the message says that the work was refused, it comes from `run` or `hold`, and your code didn't notice. The limit works, but nobody was told. Look at `ok` there too.

### `CALLER_MISSING` <a name="caller-missing"></a>

You named no caller, such as `undefined`, an empty text or an object without an `id`, or one that looks like a mistake, such as `"undefined"`. All requests without a name count as one caller, and a text such as `"undefined"` counts as the caller of that name. With a package for your framework, a request without any name counts by its address instead.

Find out why the name is missing. If the limit isn't for such a request, write [`skip`](settings.md#everyone-and-skip).

With such a package, the message can also be about an address that can't be read. Then look at [how you find it](../guides/identify-callers.md#ip-addresses). A GraphQL query over a WebSocket [has it elsewhere](../frameworks/nestjs.md#graphql).

### `CALLER_IS_RAW_IPV6` <a name="caller-is-raw-ipv6"></a>

You named a caller by their IPv6 address as it came. One home has countless of these, and each counts as somebody new. So whoever keeps changing theirs is never refused.

Write [`addressKey(address)`](settings.md#addresskey), which counts the whole network as one caller. If you want each address to count alone, write `addressKey(address, { ipv6Prefix: 128 })`.

This notice comes after some visitors, and not with the first, since Limitwell looks only at some of the addresses. If you have only a few visitors with IPv6, it may never come.

### `CALLER_KNOWN_LATER` <a name="caller-known-later"></a>

A request had one caller when it arrived and another one before the handler. So you count by address, although your user is known later.

On Fastify, register the limiter [below the hook that finds the user](../frameworks/fastify.md#signed-in-users). In NestJS, provide [the guard that finds the user](../frameworks/nestjs.md#signed-in-users) in your `AppModule`, without `Scope.REQUEST`. Where that isn't possible, name the user at the route and wrap that function in `beforeHandler()`, on [Fastify](fastify.md#beforehandler) or in [NestJS](nestjs.md#beforehandler). Let the limits for all routes count by address then.

### `CALLER_UNCLEAR` <a name="caller-unclear"></a>

A limit that all share counts how many requests of each caller wait, and it couldn't tell whose request this is.

| The message says that                                     | What to do                                                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A call names different callers, such as a user and a team | Say whose requests you mean, with [`callerFrom`](settings.md#overlimit). Until then both count as one |
| A call doesn't name the limit that `callerFrom` says      | Name it in the call, or write [`skip`](settings.md#everyone-and-skip) there                           |

### `CALLER_FILLS_LINE` <a name="caller-fills-line"></a>

One caller has more than half of a full waiting line that all share, and somebody else was refused. [Say how many of one caller may wait](../limits/waiting.md#when-everyone-shares-the-line).

### `PROXY_NOT_TRUSTED` <a name="proxy-not-trusted"></a>

Requests come through a proxy that your framework doesn't know, so all your visitors count as one. Tell [Fastify](../frameworks/fastify.md#behind-a-proxy), [Express](../frameworks/express.md#behind-a-proxy) or [NestJS](../frameworks/nestjs.md#behind-a-proxy) which proxy to trust. [On Hono](../frameworks/hono.md#behind-a-proxy), read the address that your proxy sends along. If you don't know the address of the proxy, print `request.socket.remoteAddress` for a request that came through it, or what `getConnInfo(c)` gives on Hono.

The message can also say that your visitors come through Cloudflare, but that another address than theirs is counted. Then your framework knows your own proxy, and not those of Cloudflare. Their addresses change, so let [Hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) find the visitor.

If you have no proxy, or don't use Cloudflare, someone sends the header `X-Forwarded-For` or `CF-Connecting-IP` by hand, and you can ignore this. With a framework that has no package here, there is no such notice, so [try it from outside](../guides/identify-callers.md#ip-addresses).

### `FRAMEWORK_TRUSTS_EVERY_PROXY` <a name="framework-trusts-every-proxy"></a>

Your app trusts every proxy, with `trustProxy: true` on Fastify or `app.set("trust proxy", true)` on Express, also below NestJS. So it believes the first address in the header `X-Forwarded-For`. A visitor can write one there too, and with a new one for each request they never reach a limit. You see this once each time your app starts.

If the proxy is your own, write its address in place of `true`, on [Fastify](../frameworks/fastify.md#behind-a-proxy), on [Express](../frameworks/express.md#behind-a-proxy) or in [NestJS](../frameworks/nestjs.md#behind-a-proxy).

Some hosts replace whatever a visitor sends, as [Vercel does](https://vercel.com/docs/headers/request-headers). There `true` is right, as long as nobody can reach your app around the proxy, and you can ignore this.

### `COST_UNUSABLE` <a name="cost-unusable"></a>

A cost is missing, is no number or is below 0, or `setCost` got one without a unit that a limit counts. The message says what counted instead, or that the request is refused. Correct the [`cost`](calls.md#limitstake), or what you pass to [`setCost`](calls.md#what-you-hold).

### `NEVER_FITS` <a name="never-fits"></a>

A request costs more than its limit can ever hold, so it can never pass. Raise the size or the `burst` that the message names, or split the request.

### `FAILURE_NOT_LIMITED` <a name="failure-not-limited"></a>

A hook of your Fastify app, or a guard of your NestJS app, refused an attempt before its limit on failures was checked. So anyone can guess there forever.

On Fastify, register the limiter above that hook. In NestJS, let that guard stand at its route, with `@UseGuards()`. Or put the check of the password or the key [inside `limits.run()`](../guides/identify-callers.md#api-keys).

### `FAILURE_NOT_SEEN` <a name="failure-not-seen"></a>

Many attempts didn't succeed, and your `failed` called none of them a failure. If wrong passwords were among them, anyone can guess there forever.

With [`limits.run()`](calls.md#limitsrun), `failed` gets what your function returned. Let it answer true for what that is after a wrong password, such as `{ ok: false }`:

```js
const check = await limits.run({ signIns: email }, () => checkPassword(email, password), {
  failed: (result) => !result.ok,
});
```

At a route of Fastify, [Express](express.md#failed), [Hono](hono.md#failed), [NestJS](nestjs.md#failed) or [Next.js](nextjs.md#failed), `failed` looks at what the route sends:

```js
const limiter = fastifyLimiter(limits, {
  failed: (request, reply) => reply.statusCode === 401,
});
```

If they were only broken input, there is nothing to do.

## Work and switches

### `WORK_TOO_LONG` <a name="work-too-long"></a>

Work ran longer than [`longestWork`](settings.md#definelimits), so it was told to stop and its place was given back. More can run now than the limit says.

Find out why it didn't end. If your work can take that long, raise `longestWork`.

### `WORK_END_NOT_SEEN` <a name="work-end-not-seen"></a>

Limitwell couldn't see when the work behind a route ended, mostly because its caller had left. So it gave the place back, at the latest 30 seconds after the caller had left and your handler had returned. The work may still be running, and then more runs at once than your limit allows. An attempt whose caller has left counts as failed instead.

| The message says that                  | What to do                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| The route was added before the limiter | Register the limiter above the route                                                 |
| The answer was a stream                | [Stop the stream with the signal](../frameworks/fastify.md#slow-work)                |
| Nobody could see the end               | Write the handler `async`, or return a promise that ends with the work               |
| Nobody answered, on Express            | [End the answer](../frameworks/express.md#slow-work) when the signal stops your work |
| The answer broke off, on Hono          | [Stop the stream with the signal](../frameworks/hono.md#streams)                     |
| The answer broke off, in Next.js       | [Stop the stream with the signal](../frameworks/nextjs.md#streams)                   |
| It opened a WebSocket, on Hono         | [Hold its place yourself](../frameworks/hono.md#websockets)                          |

If your handler writes into a stream, end it when the signal tells you to. Behind `@fastify/compress`, the `close` of the request or of the stream comes too late, and Limitwell gives the place back only after 30 seconds.

### `WOULD_REFUSE` <a name="would-refuse"></a>

A limit with `OverLimit.LOG_ONLY` had no room, and would have refused. That is [what it's for](../guides/pick-a-number.md#watch).

### `PAUSED` <a name="paused"></a>

Your code called [`limits.pause()`](calls.md#limitspause). If the message says that there is no pause, its time couldn't be used.

### `OVERRIDDEN` <a name="overridden"></a>

Your [`override`](settings.md#override) has switched your limits, or switched them back. If it returned a value that Limitwell doesn't know, nothing was switched, and the message shows the value.

### `CALLBACK_FAILED` <a name="callback-failed"></a>

A function of yours threw, or returned something that can't be used: an [observer](metrics.md#observers), `failed` or `override`. The message ends with the error.

No request gets through because of it, and an attempt that `failed` can't judge counts as failed.

## Mistakes at the start

A setting that can't work throws a `LimitError`, so your app doesn't start. The message says what to write instead:

```text
LimitError: The limit is -5. Write a whole number, 0 or more
```

## A notice

Notices go to `console.warn`, or to the log of your Fastify or NestJS app. To send them somewhere else, pass your own [`log`](settings.md#definelimits):

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { log: (notice) => console.error(notice.message) },
);
```

Your function gets a `Notice`:

| Field     | Type         | What it is                                      |
| --------- | ------------ | ----------------------------------------------- |
| `code`    | `NoticeCode` | One of the codes above                          |
| `message` | `string`     | The whole sentence                              |
| `limiter` | `string`     | The `name` from `defineLimits()`                |
| `limit`   | `string`     | The limit that it's about, if it's about one    |
| `route`   | `string`     | The route, with a package for your framework    |
| `error`   | `unknown`    | What was thrown, if something was               |
| `count`   | `number`     | How often it happened since it was last written |

In a program, look at the `code`, and expect some that you don't know, because the list can grow. The `message` is for people, and its wording can change with a new version of Limitwell. Until then the same notice has the same text each time, since the `count` isn't in it.

For an alarm, use [metrics](../guides/watch-your-limits.md#three-alerts).
