# Documentation

If you are new to Limitwell, read these three in order:

1. [Getting started](getting-started.md) sets a first limit, and shows how several servers share it.
2. [Choose a limit](limits/README.md) has the four kinds, and says which one fits what you want to stop.
3. [Your framework's page](#frameworks) puts them into your app, for visitors, signed-in users and a login.

[How it works](how-it-works.md) is for the curious. You can use Limitwell without it.

[Comparison](comparison.md) puts Limitwell beside `@fastify/rate-limit`, `express-rate-limit`, `@nestjs/throttler`, `rate-limiter-flexible` and `@upstash/ratelimit`. It shows what each of them can limit, where it counts, and what it does when Redis is away.

## Frameworks

- A server or an API: [Fastify](frameworks/fastify.md), [Express](frameworks/express.md), [Hono](frameworks/hono.md), [Koa](frameworks/koa.md), [NestJS](frameworks/nestjs.md)
- A website: [Next.js](frameworks/nextjs.md)
- Live connections: [WebSockets](frameworks/websockets.md)
- Without a framework: [Node](frameworks/node.md)
- [Another framework, a worker or a script](frameworks/another-framework.md)

## Limits

- [Limit requests](limits/rate.md): how many per minute, per hour or in any other period
- [Limit slow work](limits/concurrency.md): how much of it runs at the same time
- [Limit failed attempts](limits/failures.md): wrong passwords, codes and keys
- [Limit usage per month](limits/quota.md): what a plan includes, per day, week, month or year
- [Use several limits](limits/several-limits.md): for one request, all or none
- [Let requests wait](limits/waiting.md): in place of refusing them
- [Block for longer](limits/blocks.md): when someone doesn't stop
- [Count tokens or credits](limits/costs.md): in place of requests

## Guides

- [Protect a login](guides/protect-a-login.md): against guessed passwords, without locking people out
- [Protect sign-ins with better-auth](guides/protect-sign-ins-with-better-auth.md): the same limits, around its own sign-in
- [Recognize a known browser](guides/recognize-a-browser.md): so that nobody can lock an owner out
- [Identify callers](guides/identify-callers.md): by user, API key or IP address, also behind a proxy
- [Offer plans](guides/offer-plans.md): a different number for each
- [Pick a number](guides/pick-a-number.md): watch first, and then refuse
- [Limit an AI chat](guides/limit-an-ai-chat.md): by tokens, while the answer streams
- [Limit uploads and downloads](guides/limit-uploads-and-downloads.md): by number and by size
- [Limit GraphQL queries](guides/limit-graphql-queries.md): by what each one asks for
- [Call another API](guides/call-another-api.md): without going over its limit
- [Limit the jobs of each customer](guides/limit-the-jobs-of-each-customer.md): in a queue such as BullMQ
- [Tell your callers](guides/tell-your-callers.md): what a refusal says, and when to come back
- [Test your limits](guides/test-your-limits.md): without waiting for a minute
- [Switch to Limitwell](guides/switch-to-limitwell.md): from `@fastify/rate-limit`, `express-rate-limit`, `hono-rate-limiter`, `@nestjs/throttler`, `rate-limiter-flexible` or `@upstash/ratelimit`

## Run it in production

- [Go to production](guides/go-to-production.md): a short checklist
- [Choose a store](stores/README.md): memory, [Redis or Valkey](stores/redis.md), [Postgres](stores/postgres.md) or [your own](stores/another-store.md)
- [Watch your limits](guides/watch-your-limits.md): metrics, three alerts, and who was refused
- [Change limits in an emergency](guides/change-limits-in-an-emergency.md): without a new release
- [Let someone back in](guides/let-someone-back-in.md): who is locked out and calls you
- [Troubleshooting](guides/troubleshooting.md): find out why too many or too few are refused
- [Guarantees](reference/guarantees.md): what always holds, when a limit is looser, and what is kept about a caller

## API reference

- [Settings](reference/settings.md): everything that you write once, where your app starts
- [Calls](reference/calls.md): everything that you call for a request
- [Notices](reference/notices.md): what Limitwell writes to your log, and what to do about it
- [Metrics](reference/metrics.md), the [Fastify package](reference/fastify.md), the [Express package](reference/express.md), the [Hono package](reference/hono.md), the [NestJS package](reference/nestjs.md), the [Next.js package](reference/nextjs.md), the [Redis store](reference/redis.md) and the [Postgres store](reference/postgres.md)

If you know the name of a function, look it up in [the list of all functions](reference/README.md).

## Packages

| Package                                                                                        | What it's for                                         |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [`limitwell`](https://www.npmjs.com/package/limitwell)                                         | Every limit, with every framework                     |
| [`@limitwell/fastify`](https://www.npmjs.com/package/@limitwell/fastify)                       | Limitwell as a plugin for Fastify                     |
| [`@limitwell/express`](https://www.npmjs.com/package/@limitwell/express)                       | Limitwell as a middleware for Express                 |
| [`@limitwell/hono`](https://www.npmjs.com/package/@limitwell/hono)                             | Limitwell as a middleware for Hono                    |
| [`@limitwell/nestjs`](https://www.npmjs.com/package/@limitwell/nestjs)                         | Limitwell as a module and decorators for NestJS       |
| [`@limitwell/nextjs`](https://www.npmjs.com/package/@limitwell/nextjs)                         | Limitwell for the App Router of Next.js               |
| [`@limitwell/store-redis`](https://www.npmjs.com/package/@limitwell/store-redis)               | Counts in Redis or Valkey, shared by all your servers |
| [`@limitwell/store-postgres`](https://www.npmjs.com/package/@limitwell/store-postgres)         | Counts in Postgres, shared by all your servers        |
| [`@limitwell/metrics-prometheus`](https://www.npmjs.com/package/@limitwell/metrics-prometheus) | Metrics for Prometheus                                |

Update them together, since each names the version of `limitwell` that it works with.
