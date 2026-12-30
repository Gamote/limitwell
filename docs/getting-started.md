# Getting started

```sh
pnpm add limitwell
```

You need Node 22.13 or later. Limitwell works with `import` and `require`, and with TypeScript 5.6 or newer. For the examples, `package.json` needs `"type": "module"`, which `pnpm init` writes and `npm init` doesn't. With `"module": "nodenext"` and no `"type": "module"` in your `package.json`, you need TypeScript 5.8 or newer.

## Set a limit

Declare your limits once, in a file that the rest of your app can import:

```ts
// limits.ts
import { defineLimits, rate } from "limitwell";

export const limits = defineLimits({
  perUser: rate(5, { minutes: 1 }),
});
```

Every user gets 5 requests in any minute. The name `perUser` is up to you.

## Check a request

```ts
// app.ts
import { limits } from "./limits.ts";

for (const request of [1, 2, 3, 4, 5, 6]) {
  const answer = await limits.take({ perUser: "ada" });
  console.log(request, answer.ok ? "go ahead" : `wait ${answer.retryAfterSeconds} seconds`);
}
```

Run it with `node app.ts`, which needs Node 22.18 or later, and it prints:

```text
1 go ahead
2 go ahead
3 go ahead
4 go ahead
5 go ahead
6 wait 64 seconds
```

The wait is up to a fifth longer than it has to be, and a little different each time. So callers don't all come back at once.

`take` counts the request and tells you whether it can go ahead. `"ada"` is the caller, such as the ID of a user or an IP address. Each caller has their own count, so Ada never uses up what Bob has.

## Add it to your app

Call `take` for every request, and answer with status 429 when `ok` is `false`. [Your framework's page](README.md#frameworks) has the code.

## Run more than one server

Counts live in the memory of your app, so a restart clears them and two servers count apart. A [store](stores/README.md) that your servers share changes that, such as Redis or [Postgres](stores/postgres.md). For Redis, [start one](https://redis.io/docs/latest/operate/oss_and_stack/install/) first, and then add it to `limits.ts`:

```sh
pnpm add @limitwell/store-redis ioredis
```

```ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

export const limits = defineLimits(
  { perUser: rate(5, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);
```

`app` keeps your counts apart from those of other apps in the same Redis. [Share counts in Redis](stores/redis.md) says why the other two settings are there.

The rest of your code stays as it is. `app.ts` now keeps running after its last line, because it stays connected to Redis.

## Next steps

- [Choose a limit](limits/README.md) for slow work, failed logins or a monthly plan
- [Protect a login](guides/protect-a-login.md) against guessed passwords
- [Go to production](guides/go-to-production.md) with a short checklist
