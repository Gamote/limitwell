import {
  checkCallers,
  checkOptions,
  describeAllHeld,
  findAdapter,
  findUnusedLimits,
  type Mark,
  RequestField,
  readMark,
  refuseSameNames,
} from "@limitwell/http";
import {
  applyDecorators,
  type CanActivate,
  type DynamicModule,
  Inject,
  Module,
  type OnApplicationBootstrap,
  Optional,
  type Type,
  UseGuards,
} from "@nestjs/common";
import { APP_GUARD, HttpAdapterHost, ModulesContainer } from "@nestjs/core";
import { type HasFailures, LimitError, type LimitMap, type Limits } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { LimitedApp, type Shared } from "./limited-app.js";
import type { NestLimiter } from "./limiter.js";
import type { NestLimiterOptions } from "./options.js";
import { BehindEverything } from "./requests/behind-everything.js";
import type { LimitedCall } from "./requests/limited-call.js";
import { advice } from "./requests/on-nest.js";
import { addMark } from "./routes/marks.js";

/**
 * Puts your limits in front of the routes of a NestJS app. The limiter is a module for all routes, and decorators for
 * single ones. It asks before each request, refuses with an exception when there is no room, and gives back what the
 * request held once its answer is out and its handler has ended, also when the caller left first.
 *
 * ```ts
 * const limits = defineLimits({ perAddress: rate(100, { minutes: 1 }) });
 * export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits);
 *
 * @Module({ imports: [LimiterModule.forRoot({ perAddress: (request) => addressKey(request.ip) })] })
 * export class AppModule {}
 * ```
 */
export function nestLimiter<const L extends LimitMap>(
  limits: Limits<L>,
  ...[options]: HasFailures<L, keyof L> extends true
    ? [options: NestLimiterOptions<L>]
    : [options?: NestLimiterOptions<L>]
): NestLimiter<L> {
  return createLimiter(findAdapter(limits, "nestLimiter"), options) as unknown as NestLimiter<L>;
}

function createLimiter(adapter: Adapter, given: unknown) {
  const options = checkOptions(adapter, given, "nestLimiter", advice);
  if (options.showsEveryLimit) refuseSameNames([adapter]);
  const calls = new RequestField<LimitedCall>("limitwell.call");
  const unused = findUnusedLimits(adapter);
  const shared: Shared = {
    limiter: { adapter, options },
    unused,
    calls,
    behindEverything: new BehindEverything(calls),
  };
  const APP = Symbol("limitwell.app");

  class LimiterModule {
    constructor(app: LimitedApp | undefined) {
      if (app === undefined)
        throw new LimitError(
          "LimiterModule limits nothing by itself. Write `LimiterModule.forRoot({ ... })` in the `imports` of your AppModule, once",
        );
    }

    static forRoot(who: Readonly<Record<string, unknown>> = {}): DynamicModule {
      const everywhere = checkCallers(adapter, who, "LimiterModule.forRoot", advice);
      unused.addNamed(everywhere);
      const create = (modules: ModulesContainer, host: HttpAdapterHost) => {
        if ([...modules.values()].filter(({ providers }) => providers.has(APP)).length > 1)
          throw new LimitError(
            "LimiterModule.forRoot() stands in two modules, and each would count. Keep the one in your AppModule",
          );
        return new LimitedApp(shared, everywhere, modules, host);
      };
      return {
        module: LimiterModule,
        global: true,
        providers: [
          { provide: APP, useFactory: create, inject: [ModulesContainer, HttpAdapterHost] },
          { provide: APP_GUARD, useFactory: ({ guard }: LimitedApp) => guard, inject: [APP] },
        ],
        exports: [APP],
      };
    }
  }
  Module({})(LimiterModule);
  injectIfThere(LimiterModule, [APP]);

  /**
   * Stands at every marked method, or the app would start without its limits when the module is forgotten. NestJS names it
   * in an error when it can't make it.
   */
  class LimitGuard implements CanActivate, OnApplicationBootstrap {
    readonly #app: LimitedApp | undefined;
    readonly #host: HttpAdapterHost | undefined;

    constructor(app: LimitedApp | undefined, host: HttpAdapterHost | undefined) {
      this.#app = app;
      this.#host = host;
    }

    canActivate(): true {
      return true;
    }

    onApplicationBootstrap(): void {
      // A script that starts the same classes without a server gets no requests.
      if (this.#app === undefined && this.#host?.httpAdapter)
        throw new LimitError(
          "@Limit() limits nothing without its module. Add `LimiterModule.forRoot()` to the `imports` of your AppModule",
        );
    }
  }
  injectIfThere(LimitGuard, [APP, HttpAdapterHost]);

  function decorate(mark: Mark): ClassDecorator & MethodDecorator {
    unused.addNamed(mark.callers);
    return applyDecorators(addMark(mark), UseGuards(LimitGuard));
  }

  return {
    LimiterModule,
    Limit: (who: Readonly<Record<string, unknown>>, more?: unknown) =>
      decorate(readMark(adapter, who, more, "@Limit", advice)),
    SkipLimits: () => decorate({ adapter, callers: {}, isSkipped: true }),
    held: (request: object) => describeAllHeld(request, adapter),
  };
}

/** What the constructor of `target` gets. Whatever nobody provides is undefined there. */
function injectIfThere(target: object, tokens: readonly (symbol | Type)[]): void {
  for (const [at, token] of tokens.entries()) {
    Optional()(target, undefined, at);
    Inject(token)(target, undefined, at);
  }
}
