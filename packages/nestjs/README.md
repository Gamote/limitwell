# @limitwell/nestjs

Limit how much each user of your NestJS app can do, with [Limitwell](https://github.com/Gamote/limitwell#readme).

```sh
pnpm add limitwell @limitwell/nestjs
```

It works with NestJS 11 and 12, on Express, on Fastify and on NestJS's own platform, on Node 22.13 or later.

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

Behind a proxy, `request.ip` is only right if your app [knows that proxy](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/nestjs.md#behind-a-proxy). For a more reliable address, use [Hopwalk](https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nestjs.md).

[Read the documentation](https://github.com/Gamote/limitwell/blob/main/docs/frameworks/nestjs.md) for single routes, signed-in users, slow work, GraphQL and proxies.
