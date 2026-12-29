# NestJS package

Everything in [`@limitwell/nestjs`](https://www.npmjs.com/package/@limitwell/nestjs), by name. [The page about NestJS](../frameworks/nestjs.md) shows how to use it.

## `nestLimiter()`

```js
nestLimiter(limits, options?);
```

Makes a limiter out of your limits. It comes in four parts: a module for all routes, two decorators for single ones, and a function that tells you what a request holds.

```ts
import { nestLimiter } from "@limitwell/nestjs";
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });

export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits, { headers: true });
```

| Argument  | Type   | What it is                                                |
| --------- | ------ | --------------------------------------------------------- |
| `limits`  | object | What [`defineLimits()`](settings.md#definelimits) returns |
| `options` | object | See below                                                 |

| Option                | Type                                        | Default                        | What it does                                                   |
| --------------------- | ------------------------------------------- | ------------------------------ | -------------------------------------------------------------- |
| [`failed`](#failed)   | `(request, response) => boolean`            | required if you limit failures | Says whether a request failed, after your handler has answered |
| [`refuse`](#refuse)   | `(refused, request, response) => unknown`   | Limitwell's own answer         | Sends your own answer to a refused caller                      |
| [`headers`](#headers) | `boolean`, `HeaderStyle` or `HeaderStyle[]` | `false`                        | Tells callers with every answer how much they have left        |
| `problemDetails`      | `boolean`                                   | `false`                        | Writes a refusal in the standard format for errors, RFC 9457   |

Returns [`LimiterModule`](#limitermoduleforroot), [`Limit`](#limit), [`SkipLimits`](#skiplimits) and [`held`](#held).

A refused request gets an `HttpException`, so your exception filters see it. The caller gets a [status that fits the reason](calls.md#reasons), a sentence, and a `Retry-After` header if the time is known:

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
import { nestLimiter } from "@limitwell/nestjs";
import { Body, Controller, Post, UnauthorizedException } from "@nestjs/common";
import { addressKey, defineLimits, failures } from "limitwell";

const limits = defineLimits({ codes: failures(5, { minutes: 15 }) });
const { Limit } = nestLimiter(limits, {
  failed: (request, response) => response.statusCode === 401,
});

@Controller()
export class CodesController {
  @Post("code")
  @Limit({ codes: (request) => addressKey(request.ip, { ipv6Prefix: 56 }) })
  check(@Body() body?: { code?: unknown }) {
    if (body?.code !== "123456") throw new UnauthorizedException("Wrong code");
    return "welcome";
  }
}
```

Put such a limit at the route, and not on all of them. If the caller of a route leaves early, the attempt counts as failed unless the route still answers with a success, so nobody can guess for free by leaving.

If a guard checks the password, let it stand at the route too, with `@UseGuards()`. A guard for the whole app refuses before the limit is asked, so anyone could guess there forever.

One function serves all your limits. If your routes show a failure in different ways, look at `request` too.

In GraphQL, `statusCode` comes from the error of the field:

| What refuses                                              | `statusCode`                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| An `HttpException`                                        | Its status                                                                               |
| A `GraphQLError`                                          | `extensions.http.status`, or 401 and 403 for the codes `UNAUTHENTICATED` and `FORBIDDEN` |
| Any other error, whatever an exception filter makes of it | 500                                                                                      |
| A guard behind the limits, whatever it throws             | 401                                                                                      |

### `refuse`

Your function gets the refusal, with [the fields of a refused `take()`](calls.md#limitstake). Throw what the caller should get, and set `Retry-After` yourself. Only the [`headers`](#headers) that you switched on are added:

<!-- ts
import { nestLimiter } from "@limitwell/nestjs";
import { defineLimits, rate, Reason } from "limitwell";
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
import { HttpException } from "@nestjs/common";
import type { Response } from "express";

export const { LimiterModule } = nestLimiter(limits, {
  refuse(refused, request, response: Response) {
    if (refused.reason !== Reason.OVER_LIMIT) return;
    const { limit, retryAfterSeconds } = refused;
    if (retryAfterSeconds) response.setHeader("retry-after", retryAfterSeconds);
    throw new HttpException({ statusCode: 429, error: "slow_down", limit }, 429);
  },
});
```

On Fastify, write `response: FastifyReply` and `response.header(…)`. The same function answers in GraphQL, where only what it throws reaches the caller, and not what it sends with `response`.

When your function throws nothing, Limitwell's own answer goes out. So this one leaves the rarer [reasons](calls.md#reasons) to Limitwell, such as a request that can never pass, which needs another status than 429.

For a web request, you can also answer with `response`, such as with `response.status(429).send(…)`.

### `headers`

`true` sends `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. For the coming standard, import `HeaderStyle`. A list sends both:

<!-- ts
import { defineLimits, rate } from "limitwell";
const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
-->
```ts
import { HeaderStyle, nestLimiter } from "@limitwell/nestjs";

export const { LimiterModule } = nestLimiter(limits, {
  headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
});
```

The first answer then has these:

```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 99
X-RateLimit-Reset: 60
RateLimit-Policy: "perVisitor";q=100;w=60
RateLimit: "perVisitor";a=99;w=60
```

[They work as on Fastify](fastify.md#headers), which also says what they leave out, such as failed attempts.

## `LimiterModule.forRoot()`

```js
LimiterModule.forRoot(who?);
```

Switches your limits on, and says which of them hold for all routes. It belongs into the `imports` of your `AppModule`, once.

```ts
import { nestLimiter } from "@limitwell/nestjs";
import { Module } from "@nestjs/common";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
const { LimiterModule } = nestLimiter(limits);

@Module({
  imports: [LimiterModule.forRoot({ perVisitor: (request) => addressKey(request.ip) })],
})
export class AppModule {}
```

| Argument | Type   | What it is                                                     |
| -------- | ------ | -------------------------------------------------------------- |
| `who`    | object | A function for each limit, which names the caller of a request |

Leave `who` out if only single routes have limits. Without the module, an app that uses `@Limit` doesn't start, and the error says what is missing.

If a function returns nothing, such as `undefined`, the request counts by its address, and your log says [`CALLER_MISSING`](notices.md#caller-missing). To leave a limit out for some requests, return [`skip`](settings.md#everyone-and-skip).

The function gets the request of your platform. Write its type at the parameter, such as `Request` from `express`, or one of your own that says what your guard sets.

## `@Limit()`

```js
@Limit(who, options?)
```

Limits one route, or each route of a controller, besides the limits for all routes.

```ts
import { nestLimiter } from "@limitwell/nestjs";
import { Controller, Post } from "@nestjs/common";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ invites: rate(20, { hours: 1 }) });
const { Limit } = nestLimiter(limits);

@Controller()
export class InvitesController {
  @Post("invite")
  @Limit({ invites: (request) => addressKey(request.ip) })
  invite() {
    return "invited";
  }
}
```

| Argument  | Type   | What it is                                                     |
| --------- | ------ | -------------------------------------------------------------- |
| `who`     | object | A function for each limit, which names the caller of a request |
| `options` | object | See below                                                      |

| Option              | Type                                 | Default        | What it does                                                 |
| ------------------- | ------------------------------------ | -------------- | ------------------------------------------------------------ |
| `cost`              | object, or a function of the request | 1 of each unit | Says what a request costs, such as `{ tokens: 500 }`         |
| `runWhenCallerLeft` | `boolean`                            | false          | Runs the handler also if the caller has left before it began |

Several `@Limit` at one place add up, and so do those of a controller, of a class that it extends, and of the route. If the same limit stands in several places, it counts once, with the function that is closest to the route. So `@Limit({ perVisitor: () => skip })` leaves one limit out.

Name at least one limit, or you get a [`LimitError`](notices.md#mistakes-at-the-start) when your app starts. Leave `who` empty only to give an option to the limits for all routes: `@Limit({}, { cost: { tokens: 500 } })`.

Estimate a cost that you don't know yet, and correct it in the route:

<!-- ts
import { nestLimiter } from "@limitwell/nestjs";
import { Body, Controller, Post, Req } from "@nestjs/common";
import { addressKey, defineLimits, rate } from "limitwell";
declare function askModel(question: string): Promise<{ text: string; tokens: number }>;
-->
```ts
const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const { Limit, held } = nestLimiter(limits);

@Controller()
export class ChatController {
  @Post("ask")
  @Limit({ tokens: (request) => addressKey(request.ip) }, { cost: { tokens: 2_000 } })
  async ask(@Req() request: object, @Body() body?: { question?: unknown }) {
    const reply = await askModel(String(body?.question));
    held(request)?.setCost({ tokens: reply.tokens });
    return reply.text;
  }
}
```

In GraphQL, a `@Limit` at a query or a mutation counts each use of it. Above a resolver it holds for its queries and mutations, and not for each `@ResolveField`.

## `@SkipLimits()`

```js
@SkipLimits()
```

Leaves a route, or a controller, without the limits for all routes, such as a health check. At a route it leaves out those of its controller too. What a `@Limit` beside it names still holds.

## `held()`

```js
held(request);
```

Gives you what a request holds, in its handler.

```ts
import { nestLimiter } from "@limitwell/nestjs";
import { Controller, Get, Req } from "@nestjs/common";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ exports: concurrency(2) });
const { Limit, held } = nestLimiter(limits);

@Controller()
export class ExportsController {
  @Get("export")
  @Limit({ exports: (request) => addressKey(request.ip) })
  export(@Req() request: object) {
    return { willStop: held(request)?.signal !== undefined };
  }
}
```

| Argument  | Type   | What it is                                                                                |
| --------- | ------ | ----------------------------------------------------------------------------------------- |
| `request` | object | The request, from `@Req()`. In GraphQL, the `@Info()` of a field, for what that one holds |

Returns [what you hold](calls.md#what-you-hold), without `end`. It's `undefined` on a route without limits.

An error that comes from the signal, because the caller has left, stays out of your log.

## `beforeHandler()`

```js
beforeHandler(fn);
```

Checks a limit right before the handler, because its caller comes from a guard at the route, or its cost from a file that an interceptor reads.

```ts
import { beforeHandler, nestLimiter } from "@limitwell/nestjs";
import { Controller, Post, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({ uploads: rate(50_000_000, { hours: 1 }, { counts: "bytes" }) });
const { Limit } = nestLimiter(limits);

const cost = beforeHandler(({ file }: { file?: { size: number } }) => ({ bytes: file?.size ?? 1 }));

@Controller()
export class UploadsController {
  @Post("upload")
  @Limit({ uploads: (request) => addressKey(request.ip) }, { cost })
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 10_000_000 } }))
  upload(@UploadedFile() file: { size: number }) {
    return { stored: file.size };
  }
}
```

| Argument | Type             | What it is                                             |
| -------- | ---------------- | ------------------------------------------------------ |
| `fn`     | `(request) => T` | Your function that names the caller, or gives the cost |

Returns the same function, marked.

Without it, there is no file yet, and each upload here would cost 1. The whole file has been read before it's counted, so tell the interceptor how large one may be.

If `@Limit()` names several limits, wrap the functions of all, also of one for [`everyone`](settings.md#everyone-and-skip). Otherwise a single user who waits for their own limit can hold every place of the shared one.

In `forRoot()`, don't wrap a function that names the address. A request that your guard refuses never gets that far, so nobody would count it.
