# Test your limits

A test shouldn't wait for a minute, and shouldn't see the counts of another test. So make new limits for each test, and move the clock:

```ts
// limits.ts
import { concurrency, defineLimits, rate } from "limitwell";

export function makeLimits() {
  return defineLimits({
    perUser: rate(3, { minutes: 1 }),
    exports: concurrency(1),
  });
}
```

```ts
// limits.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLimits } from "./limits.ts";

test("the fourth request in a minute is refused", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const limits = makeLimits();
  const send = async () => (await limits.take({ perUser: "ada" })).ok;

  assert.deepEqual(
    [await send(), await send(), await send(), await send()],
    [true, true, true, false],
  );

  t.mock.timers.tick(60_000);
  assert.equal(await send(), true);
});
```

In your own tests, build your app with new limits, such as `buildApp(makeLimits())`, and send it requests in place of `take`. On [Hono](#with-hono) that needs no server. In NestJS, [clear the counts](#in-nestjs) instead.

Limitwell reads the time from `Date.now()`. In Vitest, move it with `vi.useFakeTimers({ toFake: ["Date"] })` and `vi.setSystemTime()`. In Jest, use `jest.spyOn(Date, "now").mockReturnValue(later)`.

## Slow work

Let the test decide when the work ends:

<!-- ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLimits } from "./limits.ts";
-->
```ts
test("a second export is refused while the first one runs", async () => {
  const limits = makeLimits();
  const work = Promise.withResolvers<void>();
  const first = limits.run({ exports: "ada" }, () => work.promise);

  assert.equal((await limits.run({ exports: "ada" }, () => {})).ok, false);

  work.resolve();
  await first;
  assert.equal((await limits.run({ exports: "ada" }, () => {})).ok, true);
});
```

## What is worth a test

Test your own part, and not whether Limitwell can count:

- Two users at the same address have a count each, and one user on two devices has one
- After five wrong passwords, the right one is refused too. Take a new email for each such test, since [the limits of `signIn`](protect-a-login.md) are the same for all
- Your health check is never refused

And send one request to every route while your own [`log`](../reference/notices.md#a-notice) collects what Limitwell says. It reports mistakes, such as a caller without a name, or an answer that your code never looks at. An empty list is what you want. Read it 21 seconds after the last request, since it can take Limitwell 20 to say that nobody looked at an answer.

## Tests about something else

Most tests aren't about limits. Switch the limits off for them with `override`, which Limitwell calls for every request:

```ts
import { defineLimits, Override, rate } from "limitwell";

const isOff = process.env.NODE_ENV === "test" && process.env.LIMITS === "off";

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { override: () => (isOff ? Override.OFF : undefined) },
);
```

It takes two variables, so that a single mistake can't switch your limits off in production.

## With Hono

Hono's [`app.request()`](https://hono.dev/docs/guides/testing) asks your app without a server. So nobody is connected, and `getConnInfo` finds no address. Pass one along as Node would:

<!-- ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { getConnInfo } from "@hono/node-server/conninfo";
import { honoLimiter } from "@limitwell/hono";
import { Hono } from "hono";
import { addressKey } from "limitwell";
import { makeLimits } from "./limits.ts";
function buildApp(limits: ReturnType<typeof makeLimits>) {
  const app = new Hono();
  app.use(honoLimiter(limits)({ perUser: (c) => addressKey(getConnInfo(c).remote.address) }));
  return app.get("/", (c) => c.text("hello"));
}
-->
```ts
const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

test("each address has a count of its own", async () => {
  const app = buildApp(makeLimits());
  const ask = async (ip: string) => (await app.request("/", {}, from(ip))).status;

  for (let i = 0; i < 3; i++) assert.equal(await ask("203.0.113.7"), 200);
  assert.equal(await ask("203.0.113.7"), 429);
  assert.equal(await ask("203.0.113.8"), 200);
});
```

## In NestJS

`@Limit` belongs to the limits in your `limits.ts`, so every app that your tests build counts with the same ones. Export `limits` from that file too, and clear the counts before each test:

<!-- ts
import { addressKey, defineLimits, rate } from "limitwell";
const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
declare function beforeEach(fn: () => Promise<void>): void;
-->
```ts
beforeEach(async () => {
  await limits.reset({ invites: addressKey("127.0.0.1") });
});
```

Name the caller as your own function does, here with `addressKey`. With another name, `reset` finds nothing to clear and answers `false`.

## With Jest

Jest can't read a package that is written as ES modules. It stops with "Must use import to load ES Module" or "Cannot use import statement outside a module". Tell it to translate Limitwell with your own code, in the `jest` part of your `package.json`:

```json
{
  "transformIgnorePatterns": ["/node_modules/(?!(\\.pnpm|@?limitwell)/)"]
}
```

This works where `transform` covers `.js` files too, as in a project from NestJS 11 with its `^.+\\.(t|j)s$`. Such a project has a second file for Jest, `test/jest-e2e.json`, which needs the line too.

## Which store to test with

Test in memory. Every store follows the same rules, and Redis has its own clock, which a test can't move.

If you do test with Redis, give every run its own name: ``redis(client, { app: `test-${randomUUID()}` })``.
