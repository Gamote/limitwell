# NestJS

```sh
pnpm add limitwell
```

Put your limits into a file of their own:

```ts
// limits.ts
import { concurrency, defineLimits, rate } from "limitwell";

export const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
  invites: rate(20, { hours: 1 }),
  exports: concurrency(2),
});
```

Check the limit in a guard:

```ts
// limits.guard.ts
import { type CanActivate, type ExecutionContext, HttpException, Injectable } from "@nestjs/common";
import { addressKey } from "limitwell";
import { limits } from "./limits.js";

@Injectable()
export class LimitsGuard implements CanActivate {
  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const answer = await limits.take({ perVisitor: addressKey(http.getRequest().ip) });
    if (answer.ok) return true;

    http.getResponse().header("Retry-After", `${answer.retryAfterSeconds ?? 1}`);
    throw new HttpException("Too many requests", 429);
  }
}
```

And register it for the whole app, in the `providers` of your module:

<!-- ts
// app.controller.ts
export declare class AppController {}
-->

```ts
// app.module.ts
import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AppController } from "./app.controller.js";
import { LimitsGuard } from "./limits.guard.js";

@Module({
  controllers: [AppController],
  providers: [{ provide: APP_GUARD, useClass: LimitsGuard }],
})
export class AppModule {}
```

Each address gets 100 requests in any minute. [`addressKey`](../guides/identify-callers.md#users-and-visitors) turns the address into a caller, so that a visitor with many IPv6 addresses counts once.

To leave your health check out, begin `canActivate` with `if (context.getClass() === HealthController) return true;`, with the name of its controller.

The guard is for HTTP. It runs [only for routes that exist](https://docs.nestjs.com/faq/request-lifecycle), and after Nest has read the body. To count every request on Express, use [the middleware](express.md) instead, with `app.use()` in `main.ts`.

## Signed-in users

Guards run in the order in which you register them. So put the one that finds the user first:

<!-- ts
import { APP_GUARD } from "@nestjs/core";
import { LimitsGuard } from "./limits.guard.js";
declare class AuthGuard {}
export { providers };
-->
```ts
const providers = [
  { provide: APP_GUARD, useClass: AuthGuard }, // sets request.user
  { provide: APP_GUARD, useClass: LimitsGuard },
];
```

In `limits.ts`, give users a limit of their own, and visitors a larger number, since a whole office can share one address:

<!-- ts
import { concurrency, defineLimits, rate } from "limitwell";
-->
```ts
export const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
  invites: rate(20, { hours: 1 }),
  exports: concurrency(2),
});
```

Then choose between them in `LimitsGuard`:

<!-- ts
import type { ExecutionContext } from "@nestjs/common";
import { addressKey, defineLimits, rate } from "limitwell";
const limits = defineLimits({ perUser: rate(100, { minutes: 1 }), perVisitor: rate(600, { minutes: 1 }) });
declare const http: ReturnType<ExecutionContext["switchToHttp"]>;
export { answer };
-->
```ts
const { user, ip } = http.getRequest();
const answer = await limits.take(user ? { perUser: user.id } : { perVisitor: addressKey(ip) });
```

## One route

Check it at the top of the handler:

<!-- ts
import { Controller, HttpException, Ip, Post } from "@nestjs/common";
import { addressKey } from "limitwell";
import { limits } from "./limits.js";
declare function sendInvite(): Promise<string>;
-->
```ts
@Controller()
export class InvitesController {
  @Post("invite")
  async invite(@Ip() ip: string) {
    const answer = await limits.take({ invites: addressKey(ip) });
    if (!answer.ok) throw new HttpException("Too many invites", 429);
    return sendInvite();
  }
}
```

To send `Retry-After` here too, take `@Res({ passthrough: true }) response: Response` as a second parameter, with the type from `express`, and set it as the guard does.

## Slow work

`concurrency` limits how much runs at the same time. Wrap the work in `run`, and its place is free again when the work ends. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import { Controller, Get, HttpException, Ip } from "@nestjs/common";
import { addressKey } from "limitwell";
import { limits } from "./limits.js";
declare function makeExport(): Promise<string>;
-->
```ts
@Controller()
export class ExportsController {
  @Get("export")
  async export(@Ip() ip: string) {
    const answer = await limits.run({ exports: addressKey(ip) }, () => makeExport());
    if (!answer.ok) throw new HttpException("Your last exports are still running", 429);
    return answer.value;
  }
}
```

## A login

Call `signIn` from [Protect a login](../guides/protect-a-login.md) in your controller. In the imports that you copy from there, write `.js` in place of `.ts`:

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

## Behind a proxy

Tell the platform under Nest which proxy to trust, or all visitors share one count. On Express:

<!-- ts
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
-->
```ts
const app = await NestFactory.create<NestExpressApplication>(AppModule);
app.set("trust proxy", "10.0.0.5"); // your proxy, or "loopback" on the same machine
```

On Fastify, pass it on as `new FastifyAdapter({ trustProxy: "10.0.0.5" })`.

With `true`, visitors can make up their address, unless your host replaces the header `X-Forwarded-For`. Behind a CDN or several proxies, the package [hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right one.

## Stop when the caller leaves

An export keeps running after its caller has left, and keeps its place. To stop it early on Express, connect two signals:

<!-- ts
import { Controller, Get, HttpException, Ip, Res } from "@nestjs/common";
import { addressKey } from "limitwell";
import { limits } from "./limits.js";
declare function makeExport(signal: AbortSignal): Promise<string>;
-->
```ts
import { finished } from "node:stream";
import type { Response } from "express";

@Controller()
export class ExportsController {
  @Get("export")
  async export(@Ip() ip: string, @Res({ passthrough: true }) response: Response) {
    const left = new AbortController();
    finished(response, () => left.abort());

    try {
      const answer = await limits.run(
        { exports: addressKey(ip) },
        (held) => makeExport(held.signal),
        { signal: left.signal },
      );
      if (!answer.ok) throw new HttpException("Your last exports are still running", 429);
      return answer.value;
    } catch (error) {
      if (!left.signal.aborted) throw error; // a caller who leaves isn't an error
    }
  }
}
```

## Stop your app

Add this class to the `providers` of your module, and call [`app.enableShutdownHooks()`](https://docs.nestjs.com/fundamentals/lifecycle-events#application-shutdown) in `main.ts`:

<!-- ts
import { limits } from "./limits.js";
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

When your platform stops the app, Nest answers the open requests first, and then closes the limits. On Fastify, give `app.listen` [an address](fastify.md#stop-your-app) too, or it breaks some of them off.

## Go further

- [Limit an AI chat](../guides/limit-an-ai-chat.md) that streams its answers
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
