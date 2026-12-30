# Limitwell

[![npm version](https://img.shields.io/npm/v/limitwell.svg)](https://www.npmjs.com/package/limitwell) [![license](https://img.shields.io/npm/l/limitwell.svg)](https://github.com/Gamote/limitwell/blob/main/LICENSE)

Limit how much each user of your app can do.

- Requests, slow work, failed logins, AI tokens, and usage per day or month
- Any framework: Fastify, Express, Hono, Koa, NestJS, Next.js, or none at all
- Any store: memory, Redis, Valkey, Postgres, or one of your own
- Exact: with 100 a minute, no more than 100 pass in any 60 seconds, wherever you start to count
- Your app keeps running when the store goes away
- Written in TypeScript, without dependencies

## Install

```sh
pnpm add limitwell
```

## Usage

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
});

const answer = await limits.take({ perUser: "ada" });

if (answer.ok) console.log("Go ahead");
else console.log(`Try again in ${answer.retryAfterSeconds} seconds`);
```

There are four kinds of limits, and one request can count at several:

```ts
import { concurrency, defineLimits, Every, failures, quota, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }), // 100 requests in any minute
  exports: concurrency(2), // 2 exports at the same time
  wrongPasswords: failures(5, { minutes: 15 }), // 5 wrong passwords in 15 minutes
  perMonth: quota(10_000, Every.MONTH), // 10,000 requests a month
});
```

## Documentation

- [Getting started](https://github.com/Gamote/limitwell/blob/main/docs/getting-started.md)
- [All pages](https://github.com/Gamote/limitwell/blob/main/docs/README.md): your framework, the limits, guides such as protecting a login, and running it in production
- [API reference](https://github.com/Gamote/limitwell/blob/main/docs/reference/README.md)
- [Comparison](https://github.com/Gamote/limitwell/blob/main/docs/comparison.md) puts Limitwell beside `@fastify/rate-limit`, `express-rate-limit`, `@nestjs/throttler` and other packages

## Contributing

Read [CONTRIBUTING.md](https://github.com/Gamote/limitwell/blob/main/CONTRIBUTING.md), and report security problems [in private](https://github.com/Gamote/limitwell/blob/main/SECURITY.md).

## License

[MIT](https://github.com/Gamote/limitwell/blob/main/LICENSE)
