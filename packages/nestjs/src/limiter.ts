import type { CheckRoute, CostOption } from "@limitwell/http";
import type { DynamicModule } from "@nestjs/common";
import type { Held, LimitMap, UnitsAt, WhoFrom } from "limitwell";
import type { NestRequest, OfRequest } from "./callers/nest-request.js";

/** Lets an app write its own type at the parameter of each function in `Options`. */
type OfAnyRequest<Options> = { [Name in keyof Options]: EachFunction<Options[Name]> };
type EachFunction<Option> = Option extends (request: never) => infer Answer
  ? OfRequest<Answer>
  : Option;

/** Who is counted, for each limit that applies. */
export type WhoPerRequest<L extends LimitMap> = OfAnyRequest<WhoFrom<L, NestRequest>>;

/** A `cost` that needs a file which an interceptor reads is written `beforeHandler((request) => ...)`. */
type RouteOptions<L extends LimitMap> = OfAnyRequest<CostOption<L, NestRequest>> & {
  /**
   * Run the handler also when the caller has already left, as a webhook should. Then `signal` doesn't fire when the
   * caller leaves. Default: false, the handler isn't started.
   */
  runWhenCallerLeft?: boolean;
};

/** `@Limit` for one set of limits. */
export interface LimitDecorator<L extends LimitMap> {
  <Who extends WhoPerRequest<L>>(
    who: CheckRoute<L, Who, "@Limit"> & Who,
  ): ClassDecorator & MethodDecorator;
  (who: WhoPerRequest<L>, options: RouteOptions<L> | undefined): ClassDecorator & MethodDecorator;
}

/** Limits the web requests and GraphQL queries of a NestJS app. */
export interface NestLimiter<L extends LimitMap> {
  /**
   * The module of the limiter. Its `forRoot()` belongs once into the `imports` of the AppModule, with the limits that hold
   * for all routes, or without any. It asks behind the guards of the modules above it, and before those of a controller or
   * a route.
   */
  readonly LimiterModule: {
    new (...all: never[]): object;
    forRoot(who?: WhoPerRequest<L>): DynamicModule;
  };
  /**
   * Limits one route, or every route of a controller, besides the limits for all routes. For a limit that holds for all
   * routes, the function here names the caller, so `@Limit({ perUser: () => skip })` leaves it out here. An option holds
   * for the limits of all routes too, so here `who` may name none: `@Limit({}, { cost: { credits: 5 } })`.
   */
  readonly Limit: LimitDecorator<L>;
  /**
   * A route, or a controller, without the limits for all routes. At a route it leaves out those of its controller too. What
   * a `@Limit` beside it names still holds.
   */
  readonly SkipLimits: () => ClassDecorator & MethodDecorator;
  /**
   * What this request holds: what is left, `setCost`, and a signal for when the caller leaves. Absent for a request without
   * limits. In GraphQL, the `info` of a field gives what this field holds, and the request what all fields hold together.
   */
  readonly held: (request: object) => Held<keyof L, UnitsAt<L, keyof L>> | undefined;
}
