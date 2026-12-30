# API reference

Everything by name. Each function has an entry with its arguments, their defaults, and what it returns.

## What most apps need

| Name                                         | What it does                                                       |
| -------------------------------------------- | ------------------------------------------------------------------ |
| [`defineLimits()`](settings.md#definelimits) | Declares your limits                                               |
| [`rate()`](settings.md#rate)                 | Limits requests in a period                                        |
| [`concurrency()`](settings.md#concurrency)   | Limits work that runs at the same time                             |
| [`failures()`](settings.md#failures)         | Limits failed attempts                                             |
| [`quota()`](settings.md#quota)               | Limits use per day, week, month or year                            |
| [`limits.take()`](calls.md#limitstake)       | Checks whether a request can go ahead, and counts it               |
| [`limits.run()`](calls.md#limitsrun)         | Checks the limits, and does your work                              |
| [`redis()`](redis.md#redis)                  | Keeps the counts in Redis or Valkey, with `@limitwell/store-redis` |
| [`postgres()`](postgres.md#postgres)         | Keeps the counts in Postgres, with `@limitwell/store-postgres`     |
| [`addressKey()`](settings.md#addresskey)     | Turns an IP address into a caller                                  |

## What some apps need

| Name                                               | When you need it                                             |
| -------------------------------------------------- | ------------------------------------------------------------ |
| [`limits.hold()`](calls.md#limitshold)             | Your work ends somewhere else, such as a stream              |
| [`limits.pause()`](calls.md#limitspause)           | An API that you call has answered with 429                   |
| [`limits.inspect()`](calls.md#limitsinspect)       | You show people what they have left                          |
| [`limits.reset()`](calls.md#limitsreset)           | You let someone back in                                      |
| [`limits.explain()`](calls.md#limitsexplain)       | You read your limits in plain words                          |
| [`limits.close()`](calls.md#limitsclose)           | Your app stops                                               |
| [`everyone`](settings.md#everyone-and-skip)        | All callers share one count                                  |
| [`skip`](settings.md#everyone-and-skip)            | A limit isn't for this caller                                |
| [`memory()`](settings.md#memory)                   | One process is all there is                                  |
| [`parseRate()`](settings.md#parserate)             | You keep a rate in an environment variable                   |
| [`prometheus()`](metrics.md#prometheus)            | You collect metrics, with `@limitwell/metrics-prometheus`    |
| [`defineStore()`](../stores/another-store.md)      | Your counts live in another database, with `limitwell/store` |
| [`storeSuite`](../stores/another-store.md#test-it) | You write a store, with `limitwell/store-suite`              |

## For Fastify

| Name                                            | What it does                                       |
| ----------------------------------------------- | -------------------------------------------------- |
| [`fastifyLimiter()`](fastify.md#fastifylimiter) | Makes your limiter, a Fastify plugin               |
| [`limiter.route()`](fastify.md#limiterroute)    | Adds limits to one route                           |
| [`limiter.skip`](fastify.md#limiterskip)        | Leaves a route without limits                      |
| [`limiter.held()`](fastify.md#limiterheld)      | Gives you what a request holds, such as its signal |
| [`beforeHandler()`](fastify.md#beforehandler)   | Checks a limit right before the handler            |

## For Express

| Name                                            | What it does                                       |
| ----------------------------------------------- | -------------------------------------------------- |
| [`expressLimiter()`](express.md#expresslimiter) | Makes your limiter for Express                     |
| [`limiter()`](express.md#limiter)               | Limits every route below it, or one route          |
| [`limiter.held()`](express.md#limiterheld)      | Gives you what a request holds, such as its signal |

## For Hono

| Name                                    | What it does                                       |
| --------------------------------------- | -------------------------------------------------- |
| [`honoLimiter()`](hono.md#honolimiter)  | Makes your limiter for Hono                        |
| [`limiter()`](hono.md#limiter)          | Limits every route below it, or one route          |
| [`limiter.held()`](hono.md#limiterheld) | Gives you what a request holds, such as its signal |

## For NestJS

| Name                                                        | What it does                                       |
| ----------------------------------------------------------- | -------------------------------------------------- |
| [`nestLimiter()`](nestjs.md#nestlimiter)                    | Makes your limiter for NestJS, in four parts       |
| [`LimiterModule.forRoot()`](nestjs.md#limitermoduleforroot) | Limits every route of your app                     |
| [`@Limit()`](nestjs.md#limit)                               | Adds limits to one route, or to a controller       |
| [`@SkipLimits()`](nestjs.md#skiplimits)                     | Leaves a route without limits                      |
| [`held()`](nestjs.md#held)                                  | Gives you what a request holds, such as its signal |
| [`beforeHandler()`](nestjs.md#beforehandler)                | Checks a limit right before the handler            |

## For Next.js

| Name                                      | What it does                                            |
| ----------------------------------------- | ------------------------------------------------------- |
| [`nextLimiter()`](nextjs.md#nextlimiter)  | Makes your limiter for Next.js                          |
| [`limiter()`](nextjs.md#limiter)          | Limits one route, or what your `proxy.ts` stands before |
| [`limiter.held()`](nextjs.md#limiterheld) | Gives you what a request holds, such as its signal      |

## Constants

`OverLimit.LOG_ONLY` and `"LOG_ONLY"` are the same. With the constant, your editor explains each value.

| Constant                                 | Where you use it                       |
| ---------------------------------------- | -------------------------------------- |
| [`OverLimit`](settings.md#overlimit)     | In the option `overLimit`              |
| [`StoreDown`](settings.md#whenstoredown) | In the option `whenStoreDown`          |
| [`Burst`](settings.md#burst)             | In the option `burst`                  |
| [`Every`](settings.md#quota)             | In a quota                             |
| [`Override`](settings.md#override)       | In what `override` returns             |
| [`HeaderStyle`](fastify.md#headers)      | In the option `headers` of a framework |
| [`Reason`](calls.md#reasons)             | To compare with `answer.reason`        |
| [`Outcome`](metrics.md#outcomes)         | In an observer                         |
| [`NoticeCode`](notices.md)               | In your own `log`                      |
| `LimitKind`                              | In a package that connects a framework |

What only somebody needs who writes a store comes from [`limitwell/store`](../stores/without-define-store.md#what-limitwellstore-has-for-you).

## Errors

| Error                                                              | When you get it                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------ |
| [`LimitError`](notices.md#mistakes-at-the-start)                   | A setting can't work, or you name no limit or an unknown one |
| [`StoreDownError`](calls.md#errors)                                | You called `inspect` or `reset` while the store was away     |
| [`NoConnection`](../stores/another-store.md#what-change-has-to-do) | A store of your own throws it when its connection is lost    |

## Log messages and guarantees

- [Notices](notices.md): what Limitwell writes to your log, and what to do about it
- [Guarantees](guarantees.md): what always holds, and when a limit is looser
