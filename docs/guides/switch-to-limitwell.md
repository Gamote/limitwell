# Switch to Limitwell

Write the same limits here, let both count for a while, and then take the old ones out.

[Comparison](../comparison.md) shows what each of these packages can do, and what Limitwell doesn't have.

## 1. Write your limits

From [`@fastify/rate-limit`](https://github.com/fastify/fastify-rate-limit), for the [package for Fastify](../frameworks/fastify.md):

| You have                            | You write                                                                              |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| `max: 100, timeWindow: "1 minute"`  | `rate(100, { minutes: 1 })`                                                            |
| `keyGenerator`                      | The function that names the caller, such as `(request) => addressKey(request.ip)`      |
| `max` as a function                 | [A function](offer-plans.md#a-number-for-each-customer). Load the number first         |
| `allowList`                         | [`skip`](../limits/several-limits.md#leave-someone-out) as the caller                  |
| `config: { rateLimit: { max: 3 } }` | A second limit with [`limiter.route`](../frameworks/fastify.md#one-route)              |
| `config: { rateLimit: false }`      | `limiter.skip`                                                                         |
| `hook: "preHandler"`                | [`beforeHandler`](../frameworks/fastify.md#a-caller-from-the-body) around the function |
| `errorResponseBuilder`              | [`refuse`](../reference/fastify.md#fastifylimiter)                                     |
| `x-ratelimit-*` headers             | [`headers: true`](../reference/fastify.md#headers), since they are off by default      |
| `continueExceeding`                 | [`block`](../limits/blocks.md), which more requests don't make longer                  |

A route with a limit of its own has the general one too. To leave that out, write `limiter.route({ perVisitor: () => skip, invites: byAddress })`.

From [`express-rate-limit`](https://github.com/express-rate-limit/express-rate-limit), for the [package for Express](../frameworks/express.md):

| You have                           | You write                                                                                                                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `windowMs: 60_000, limit: 100`     | `rate(100, { minutes: 1 })`                                                                                                                                                                   |
| `keyGenerator`                     | The function that names the caller, such as `(req) => addressKey(req.ip, { ipv6Prefix: 56 })`, which counts IPv6 as before                                                                    |
| `limit` as a function              | [A function](offer-plans.md#a-number-for-each-customer). Load the number first                                                                                                                |
| `skip`                             | [`skip`](../limits/several-limits.md#leave-someone-out) as the caller                                                                                                                         |
| `skipSuccessfulRequests: true`     | [`failures`](../limits/failures.md) at the route that checks a code, with [`failed`](../reference/express.md#failed): `(req, res) => res.statusCode >= 400`. No header says how many are left |
| `skipFailedRequests: true`         | [A cost](../limits/costs.md) of 1, and `limiter.held(req)?.setCost({ invites: 0 })` where your route fails                                                                                    |
| `handler`, `message`, `statusCode` | [`refuse`](../reference/express.md#refuse)                                                                                                                                                    |
| `legacyHeaders`, on by default     | [`headers: true`](../reference/express.md#headers). `X-RateLimit-Reset` is then a number of seconds from now, and no time of day                                                              |
| `standardHeaders`                  | [`headers: HeaderStyle.DRAFT_12`](../reference/express.md#headers), which looks different from drafts 6 to 8                                                                                  |
| `req.rateLimit`                    | [`limiter.held(req)`](../reference/express.md#limiterheld)                                                                                                                                    |
| `store`                            | [A store](../stores/README.md)                                                                                                                                                                |
| `passOnStoreError: true`           | [`whenStoreDown: StoreDown.ALLOW`](../reference/settings.md#whenstoredown). By default each server counts alone                                                                               |

From [`hono-rate-limiter`](https://github.com/rhinobase/hono-rate-limiter), for the [package for Hono](../frameworks/hono.md):

| You have                           | You write                                                                                                                                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `windowMs: 60_000, limit: 100`     | `rate(100, { minutes: 1 })`                                                                                                                                                       |
| `keyGenerator`                     | The function that names the caller. If yours is `async`, do that part in a middleware above it                                                                                    |
| `limit` as a function              | [A function](offer-plans.md#a-number-for-each-customer). Load the number first                                                                                                    |
| `skip`                             | [`skip`](../limits/several-limits.md#leave-someone-out) as the caller                                                                                                             |
| `skipSuccessfulRequests: true`     | [`failures`](../limits/failures.md) at the route that checks a code, with [`failed`](../reference/hono.md#failed): `(c) => c.res.status >= 400`. No header says how many are left |
| `skipFailedRequests: true`         | [A cost](../limits/costs.md) of 1, and `limiter.held(c)?.setCost({ invites: 0 })` where your route fails                                                                          |
| `handler`, `message`, `statusCode` | [`refuse`](../reference/hono.md#refuse)                                                                                                                                           |
| `standardHeaders`, on by default   | [`headers: HeaderStyle.DRAFT_12`](../reference/hono.md#headers), which looks different from drafts 6 and 7                                                                        |
| `c.get("rateLimit")`               | [`limiter.held(c)`](../reference/hono.md#limiterheld)                                                                                                                             |
| `store`                            | [A store](../stores/README.md)                                                                                                                                                    |
| `binding`, on Cloudflare           | Nothing. Stay with Cloudflare's own limits there                                                                                                                                  |
| `webSocketLimiter`                 | [`limits.take()`](../reference/calls.md#limitstake) in your `onMessage`                                                                                                           |

From [`@nestjs/throttler`](https://github.com/nestjs/throttler), for the [package for NestJS](../frameworks/nestjs.md):

| You have                                         | You write                                                                                                            |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `{ limit: 100, ttl: 60_000 }`                    | `rate(100, { minutes: 1 })`                                                                                          |
| `ThrottlerModule.forRoot()` and `ThrottlerGuard` | `LimiterModule.forRoot()`, with the function that names the caller                                                   |
| `getTracker`                                     | That function, such as `(request) => addressKey(request.ip)`. If yours asks a database, do that in a guard before it |
| `@Throttle()`                                    | A second limit with [`@Limit()`](../frameworks/nestjs.md#one-route)                                                  |
| `@SkipThrottle()`                                | `@SkipLimits()`, which leaves out all limits                                                                         |
| Several throttlers with names                    | A limit for each name, all in `LimiterModule.forRoot()`                                                              |
| `@SkipThrottle({ short: true })`                 | `@Limit({ short: () => skip })`                                                                                      |
| `limit` as a function                            | [A function](offer-plans.md#a-number-for-each-customer). Load the number first                                       |
| `skipIf`                                         | [`skip`](../limits/several-limits.md#leave-someone-out) as the caller                                                |
| `blockDuration`, by default as long as `ttl`     | [`block`](../limits/blocks.md), if you want one. Without it, callers get in again as soon as there is room           |
| `errorMessage`                                   | [`refuse`](../reference/nestjs.md#refuse)                                                                            |
| `X-RateLimit-*` headers                          | [`headers: true`](../reference/nestjs.md#headers), since they are off by default. No name stands at their end        |
| `storage`                                        | [A store](../stores/README.md)                                                                                       |
| `forRootAsync`                                   | Nothing. [Read the address of your Redis](../frameworks/nestjs.md#several-servers) from the environment              |
| A guard of your own for GraphQL                  | Nothing. [The same limits hold there](../frameworks/nestjs.md#graphql)                                               |

The throttler counts each route by itself, and Limitwell counts all routes together. So choose a larger number for all routes, and give a route that needs a small one its own limit. That route has the general limit too. To leave it out, write `@SkipLimits()` beside `@Limit()`.

From [`rate-limiter-flexible`](https://github.com/animir/node-rate-limiter-flexible):

| You have                           | You write                                                                                                                    |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `points: 100, duration: 60`        | `rate(100, { minutes: 1 })`                                                                                                  |
| `consume(key)`, which rejects      | `take`, which never rejects. Look at `answer.ok`                                                                             |
| `consume(key, 5)`                  | [`counts` and `cost`](../limits/costs.md). A refused request costs nothing                                                   |
| `blockDuration`                    | [`block`](../limits/blocks.md)                                                                                               |
| `execEvenly: true`                 | `burst: 1` with [`waitUpTo`](../limits/waiting.md)                                                                           |
| `insuranceLimiter`                 | Nothing. Each server counts alone by default while the store is away                                                         |
| `keyPrefix`                        | `name`                                                                                                                       |
| `get(key)`, `delete(key)`          | [`inspect` and `reset`](let-someone-back-in.md)                                                                              |
| `get` and `consume` around a login | [`failures`](protect-a-login.md) with `run`                                                                                  |
| A store in another database        | Redis, Valkey or memory, [a store for Postgres](../stores/on-postgres.md) to copy, or [your own](../stores/another-store.md) |

From [`@upstash/ratelimit`](https://github.com/upstash/ratelimit-js), for the [package for Next.js](../frameworks/nextjs.md):

| You have                                                                                                                  | You write                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Ratelimit.slidingWindow(100, "1 m")` or `fixedWindow`                                                                    | `rate(100, { minutes: 1 })`                                                                                                                             |
| `Ratelimit.tokenBucket(5, "10 s", 50)`                                                                                    | `rate(5, { seconds: 10 }, { burst: 50 })`                                                                                                               |
| `redis: Redis.fromEnv()`                                                                                                  | [`store: redis(client, { app: "shop" })`](../stores/redis.md), with a client that keeps its connection, such as ioredis                                 |
| `limit(id)` and `success` in a route or in `proxy.ts`                                                                     | [`limiter({ perUser: … }, handler)`](../frameworks/nextjs.md). In a server action [`limits.take()`](../reference/calls.md#limitstake), and look at `ok` |
| `remaining` and `reset`, for headers                                                                                      | [`headers: true`](../reference/nextjs.md#headers). `X-RateLimit-Reset` is a number of seconds from now, and no time of day                              |
| A `Ratelimit` for each plan                                                                                               | One limit with [a number for each plan](offer-plans.md)                                                                                                 |
| Several `Ratelimit`, one after the other                                                                                  | All of them in one call. A request that one refuses [costs nothing at the others](../limits/several-limits.md)                                          |
| `limit(id, { rate: 5 })`                                                                                                  | [`counts` and `cost`](../limits/costs.md)                                                                                                               |
| `blockUntilReady(id, 30_000)`                                                                                             | [`overLimit: { waitUpTo: { seconds: 30 } }`](../limits/waiting.md)                                                                                      |
| `getRemaining`, `resetUsedTokens`                                                                                         | [`inspect` and `reset`](let-someone-back-in.md)                                                                                                         |
| `dynamicLimits`                                                                                                           | [A function](change-limits-in-an-emergency.md) that gives the number                                                                                    |
| `timeout`, after which everybody gets in                                                                                  | Nothing. Each server counts alone by default while the store is away                                                                                    |
| `analytics`                                                                                                               | [Metrics](watch-your-limits.md) of your own. There is no dashboard                                                                                      |
| `pending` and `waitUntil`                                                                                                 | Nothing                                                                                                                                                 |
| `enableProtection`, which refuses by address, user agent, country or identifier, and brings a daily list of bad addresses | Your own check, before the limit. Limitwell brings no such list                                                                                         |

Limitwell talks to Redis over a connection, and not over HTTP. So on the Edge runtime, on Cloudflare Workers and with `MultiRegionRatelimit`, stay with Upstash. We haven't tried Limitwell with the databases of Upstash, so let [both count](#2-let-both-count) on a test system first if you keep yours.

## 2. Let both count

Add `overLimit: OverLimit.LOG_ONLY` to each limit, and check Limitwell first. It counts everything and refuses nobody:

```ts
import { defineLimits, OverLimit, rate } from "limitwell";

export const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
});
```

In NestJS, a guard that your `AppModule` provides runs before Limitwell, which then never sees what `ThrottlerGuard` refuses. So provide that guard in a module of its own, and import this one below `LimiterModule.forRoot()`.

After a busy day, compare [who Limitwell would refuse](watch-your-limits.md#who-was-refused) with what your old limiter did.

A few more refusals are normal. Most of these packages start again from zero when a minute is over, so someone can send 99 requests at its end and 100 right after. Limitwell never lets [more than 100 through in any 60 seconds](../limits/rate.md#what-the-number-means).

If one address has nearly all refusals, it's probably your proxy. [Tell your app to trust it](identify-callers.md#ip-addresses).

## 3. Switch

Take the old limiter and `LOG_ONLY` out in the same release. In memory, everyone has their full number once more, as after a restart. A store keeps what it counted while you watched, so whoever is over the number is refused at once. To go back, put both in again.

If your clients read the body or the headers of a refusal, check that [they still understand it](tell-your-callers.md).
