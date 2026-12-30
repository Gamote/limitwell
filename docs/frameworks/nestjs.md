# NestJS

```sh
pnpm add limitwell @limitwell/nestjs
```

The package works with NestJS 12 and 11 (11.0.13 or later), on Express, on Fastify and on NestJS's own platform (12.4.0 or later).

Put your limits into a file of their own:

```ts
// limits.ts
import { nestLimiter } from "@limitwell/nestjs";
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits);
```

And switch them on in your `AppModule`:

<!-- ts
// app.controller.ts
export declare class AppController {}
-->

```ts
// app.module.ts
import { Module } from "@nestjs/common";
import { addressKey } from "limitwell";
import { AppController } from "./app.controller.js";
import { LimiterModule } from "./limits.js";

@Module({
  imports: [LimiterModule.forRoot({ perVisitor: (request) => addressKey(request.ip) })],
  controllers: [AppController],
})
export class AppModule {}
```

Each address gets 100 requests in any minute, in all modules together. After that, your app answers with status 429, and the header `Retry-After` says when to come back.

If your project writes imports without `.js`, as those from NestJS 11 do, leave it out here too. Tests with Jest need [one more line](../guides/test-your-limits.md#with-jest).

Behind a proxy, `request.ip` is only right if your app [knows that proxy](#behind-a-proxy). For a more reliable address, use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nestjs.md).

## Signed-in users

In `limits.ts`, give users a limit of their own, and visitors a larger number, since a whole office can share one address:

```ts
import { nestLimiter, type NestRequest } from "@limitwell/nestjs";
import { addressKey, defineLimits, rate, skip } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits);

// what your guard sets
interface AppRequest extends NestRequest {
  user?: { id: string };
}

export const byUser = ({ user }: AppRequest) => (user ? user.id : skip);
export const byVisitor = ({ user, ip }: AppRequest) => (user ? skip : addressKey(ip));
```

Look at what your guard really sets. In [NestJS's example for Passport](https://docs.nestjs.com/recipes/passport), the user has a `userId` and no `id`.

`skip` means that the limit isn't for this request. On a route that is only for signed-in users, write `user?.id ?? addressKey(ip)` instead, so that it stays limited if your guard is ever missing there.

The guard that finds the user has to run first. Provide it in your `AppModule`:

<!-- ts
// with-users.ts
import { type NestRequest, nestLimiter } from "@limitwell/nestjs";
import { addressKey, defineLimits, rate, skip } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

export const { LimiterModule, Limit } = nestLimiter(limits);

interface AppRequest extends NestRequest {
  user?: { id: string };
}

export const byUser = ({ user }: AppRequest) => (user ? user.id : skip);
export const byVisitor = ({ user, ip }: AppRequest) => (user ? skip : addressKey(ip));
-->

<!-- ts
import { type CanActivate, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { byUser, byVisitor, LimiterModule } from "./with-users.js";
declare class AuthGuard implements CanActivate {
  canActivate(): boolean;
}
-->
```ts
@Module({
  imports: [LimiterModule.forRoot({ perUser: byUser, perVisitor: byVisitor })],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }], // sets request.user
})
export class AppModule {}
```

If a module of its own provides the guard, import that one above `LimiterModule.forRoot()`. Give the guard no `Scope.REQUEST`, or it runs after the limits.

A guard that stands at a controller or a route runs after the limits for all routes, which don't know the user yet. So let them count everybody by address, as in the first example. Name the user at the controller, and wrap the function in `beforeHandler`:

<!-- ts
import { type CanActivate, Controller, UseGuards } from "@nestjs/common";
import { byUser, Limit } from "./with-users.js";
declare class AuthGuard implements CanActivate {
  canActivate(): boolean;
}
-->
```ts
import { beforeHandler } from "@limitwell/nestjs";

@Controller("orders")
@UseGuards(AuthGuard)
@Limit({ perUser: beforeHandler(byUser) })
export class OrdersController {}
```

If you forget it, your log says [`CALLER_KNOWN_LATER`](../reference/notices.md#caller-known-later). Don't wrap the function for the address too: a request that your guard refuses never gets that far, so nobody would count it.

With [a number for each plan](../guides/offer-plans.md), one limit is enough. Visitors are a plan too:

<!-- ts
import { nestLimiter } from "@limitwell/nestjs";
import { addressKey, defineLimits, rate } from "limitwell";
-->
```ts
const limits = defineLimits({
  perCaller: rate({ visitor: 300, free: 60, paid: 1_000 }, { minutes: 1 }),
});

export const { LimiterModule } = nestLimiter(limits);

interface AppRequest {
  ip?: string;
  user?: { id: string; plan: "free" | "paid" };
}

export const byCaller = ({ user, ip }: AppRequest) =>
  user ?? ({ id: addressKey(ip), plan: "visitor" } as const);
```

## One route

`@Limit` adds a limit to a single route, and `@SkipLimits` leaves a route out:

<!-- ts
// all-limits.ts
import { type NestRequest, nestLimiter } from "@limitwell/nestjs";
import { addressKey, concurrency, defineLimits, rate } from "limitwell";

export const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
  invites: rate(20, { hours: 1 }),
  exports: concurrency(2),
  reports: concurrency(1),
  perInbox: rate(3, { hours: 1 }),
});

export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits);

export const byAddress = (request: NestRequest) => addressKey(request.ip);
-->

<!-- ts
import { Controller, Get, Post } from "@nestjs/common";
import { byAddress, Limit, SkipLimits } from "./all-limits.js";
declare function sendInvite(): Promise<string>;
-->
```ts
@Controller()
export class InvitesController {
  @Post("invite")
  @Limit({ invites: byAddress })
  invite() {
    return sendInvite();
  }

  @Get("health")
  @SkipLimits()
  health() {
    return "ok";
  }
}
```

In `limits.ts`, add `invites: rate(20, { hours: 1 })` to your limits, and the function that names the caller:

```ts
import type { NestRequest } from "@limitwell/nestjs";
import { addressKey } from "limitwell";

export const byAddress = (request: NestRequest) => addressKey(request.ip);
```

The route has the limits for all routes too. If you want only its own, write both decorators.

Above a controller, they hold for all of its routes. It doesn't matter where they stand among your other decorators.

## Slow work

`concurrency` limits how much runs at the same time. The place is free again when your handler has ended and its answer is out. For someone who is signed in, pass their ID, or an office shares the two places of `exports: concurrency(2)`:

<!-- ts
import { Controller, Get, Req } from "@nestjs/common";
import { byAddress, held, Limit } from "./all-limits.js";
declare function makeExport(signal: AbortSignal | undefined): Promise<string>;
-->
```ts
@Controller()
export class ExportsController {
  @Get("export")
  @Limit({ exports: byAddress })
  export(@Req() request: object) {
    return makeExport(held(request)?.signal);
  }
}
```

The signal stops the work when the caller leaves. Return the promise of your work, as here, so that Limitwell sees when it has ended.

If your handler returns an Observable, its place is free as soon as the caller leaves, because NestJS stops listening then. Work that goes on behind it, such as a query in `from()`, has to stop with the signal too.

The operator `timeout()` in an interceptor gives up on your handler, but doesn't stop it. So its place stays taken for up to 30 seconds. Stop the work itself after some time, such as with `AbortSignal.timeout(5000)`.

## Downloads

A `StreamableFile` and server-sent events keep their place until the last byte is out, or until the caller leaves:

<!-- ts
import type { Readable } from "node:stream";
import { Controller, Get } from "@nestjs/common";
import { byAddress, Limit } from "./all-limits.js";
declare function readRows(): Readable;
-->
```ts
import { StreamableFile } from "@nestjs/common";

@Controller()
export class RowsController {
  @Get("rows")
  @Limit({ exports: byAddress })
  rows() {
    return new StreamableFile(readRows());
  }
}
```

If you write the stream yourself, make it with [`Readable.from`](https://nodejs.org/api/stream.html#streamreadablefromiterable-options). That one closes only when its work has stopped.

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in your controller. That guide imports `./users.ts`. Write `./users.js` there, or `./users` in a project from NestJS 11:

<!-- ts
import { Body, Controller, HttpException, Ip, Post } from "@nestjs/common";
type Answer = { ok: true; value: boolean } | { ok: false };
declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->
```ts
@Controller()
export class LoginController {
  @Post("login")
  async login(@Ip() ip: string, @Body() body?: { email?: unknown; password?: unknown }) {
    const { email, password } = body ?? {};
    if (!email || !password || typeof email !== "string" || typeof password !== "string") {
      throw new HttpException("Send an email and a password", 400);
    }

    const answer = await signIn(ip, email, password);
    if (!answer.ok) throw new HttpException("Too many attempts", 429);
    if (!answer.value) throw new HttpException("Wrong email or password", 401);
    return { welcome: true };
  }
}
```

For other attempts, such as codes from a text message, `@Limit` can count the ones that your route refuses. [`failed`](../reference/nestjs.md#failed) says which they are.

## Behind a proxy

Tell the platform under NestJS which proxy to trust, or all visitors share one count. On Express:

<!-- ts
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
-->
```ts
const app = await NestFactory.create<NestExpressApplication>(AppModule);
app.set("trust proxy", "10.0.0.5"); // the address of your proxy
```

On Fastify, write `new FastifyAdapter({ trustProxy: "10.0.0.5" })`, and on NestJS's own platform `new NodeAdapter({ trustProxy: "10.0.0.5" })`. If the proxy runs on the same machine, its name is `"loopback"`. A range such as `"10.0.0.0/8"` works too.

With `true`, visitors can make up their address, unless [your host replaces the header](../reference/notices.md#framework-trusts-every-proxy). Behind a CDN or several proxies, [Hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right one.

## A caller from the body

NestJS has read the body before it asks the limits, so the function can use it. Your pipes haven't checked it yet:

<!-- ts
import { Controller, Post } from "@nestjs/common";
import { Limit } from "./all-limits.js";
declare function sendResetMail(): Promise<void>;
-->
```ts
interface ResetRequest {
  body?: { email?: unknown };
}

const byInbox = ({ body }: ResetRequest) => String(body?.email).trim().toLowerCase();

@Controller()
export class PasswordController {
  @Post("reset-password")
  @Limit({ perInbox: byInbox })
  reset() {
    return sendResetMail();
  }
}
```

A file from `FileInterceptor` comes later. Wrap a function that needs it in [`beforeHandler`](../reference/nestjs.md#beforehandler).

## GraphQL

The same limits hold for GraphQL. Those for all routes count a query once, however many fields it asks for. One at a query or a mutation counts each time that somebody uses it, so nobody can try 50 codes in a single request:

<!-- ts
import { Args, Mutation, Resolver } from "@nestjs/graphql";
import { byAddress, Limit } from "./all-limits.js";
declare function sendInvite(email: string): Promise<boolean>;
-->
```ts
@Resolver()
export class InvitesResolver {
  @Mutation(() => Boolean, { nullable: true })
  @Limit({ invites: byAddress })
  invite(@Args("email") email: string) {
    return sendInvite(email);
  }
}
```

A refusal is an error of that field. With Apollo, look at its `extensions.status`, which is 429. The `code` beside it says `INTERNAL_SERVER_ERROR`, as for most errors in NestJS. Let the mutation be `nullable`, or one refusal hides from the caller which other invites went out.

A query over a WebSocket has no `request.ip`, so all of these count as one caller. Name the user, or take the address of the connection, which behind a proxy is that of the proxy:

```ts
import type { IncomingMessage } from "node:http";
import { addressKey } from "limitwell";

interface GraphqlRequest {
  ip?: string;
  extra?: { request: IncomingMessage };
}

export const byConnection = ({ ip, extra }: GraphqlRequest) =>
  addressKey(ip ?? extra?.request.socket.remoteAddress);
```

NestJS asks no guards for a `@ResolveField`. If you limit one, write `fieldResolverEnhancers: ["guards", "interceptors"]` in `GraphQLModule.forRoot()`. Then your other guards run for each such field too.

To let a large query cost more than a small one, [count points](../guides/limit-graphql-queries.md).

## Jobs, messages and WebSockets

`@Limit` is for web requests and GraphQL. At a timed job, a message or an event of a WebSocket it does nothing, and your log says so. Export `limits` from `limits.ts` too, and wrap the work in `run`:

<!-- ts
import { limits } from "./all-limits.js";
declare function makeReport(customer: string): Promise<void>;
declare function MessagePattern(name: string): MethodDecorator;
declare function Payload(): ParameterDecorator;
-->
```ts
export class ReportsController {
  @MessagePattern("report")
  async report(@Payload() { customer }: { customer: string }) {
    const answer = await limits.run({ reports: customer }, () => makeReport(customer));
    return { done: answer.ok };
  }
}
```

[Limit the jobs of each customer](../guides/limit-the-jobs-of-each-customer.md) shows what to do with a job that finds no room.

## Several servers

With [Redis or Postgres](../stores/README.md), all your servers count together. Create its client in `limits.ts`:

```ts
import { nestLimiter } from "@limitwell/nestjs";
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { defineLimits, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

const limits = defineLimits(
  { perVisitor: rate(100, { minutes: 1 }) },
  { store: redis(client, { app: "shop" }) },
);

export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits);
```

Your limits are made when this file is loaded, before NestJS has a `ConfigService`. If the address of your Redis stands in a `.env` file, let the command that starts your app read it: `nest start --env-file .env`, or `node --env-file=.env dist/main.js`.

## What isn't counted

NestJS asks your limits when it has found the route and your user. So a request for an address that doesn't exist isn't counted, and neither is one with broken JSON. The same goes for a GraphQL query that reaches none of your resolvers, such as one with a mistake or one that only reads the schema.

If somebody floods you with those, put [the package for Express](express.md) in front, which counts everything that arrives. Give it a limit of its own:

<!-- ts
import { expressLimiter } from "@limitwell/express";
import { NestFactory } from "@nestjs/core";
import { addressKey, defineLimits, rate } from "limitwell";
import { AppModule } from "./app.module.js";
-->
```ts
// main.ts
const everything = expressLimiter(defineLimits({ perAddress: rate(1_000, { minutes: 1 }) }));

const app = await NestFactory.create(AppModule);
app.use(everything({ perAddress: (req) => addressKey(req.ip) }));
await app.listen(3000);
```

On Fastify, [its own package](fastify.md) does the same:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { addressKey, defineLimits, rate } from "limitwell";
import { AppModule } from "./app.module.js";
-->
```ts
const everything = fastifyLimiter(defineLimits({ perAddress: rate(1_000, { minutes: 1 }) }));

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());
await app.register(everything, { perAddress: (request) => addressKey(request.ip) });
await app.listen(3000);
```

## Stop your app

Add this class to the `providers` of your `AppModule`, and call [`app.enableShutdownHooks()`](https://docs.nestjs.com/fundamentals/lifecycle-events#application-shutdown) in `main.ts`:

<!-- ts
import { limits } from "./all-limits.js";
-->
```ts
import { Injectable, type OnApplicationShutdown } from "@nestjs/common";

@Injectable()
export class CloseLimits implements OnApplicationShutdown {
  async onApplicationShutdown() {
    await limits.close({ within: { seconds: 10 } });
  }
}
```

When your platform stops the app, NestJS answers the open requests first, and then closes the limits. On Fastify, give `app.listen` [an address](fastify.md#stop-your-app) too, or it breaks some of them off.

## Go further

- [See all options](../reference/nestjs.md#nestlimiter), such as [your own answer](../reference/nestjs.md#refuse) to a refused caller
- [Switch to Limitwell](../guides/switch-to-limitwell.md#1-write-your-limits) from `@nestjs/throttler`
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
