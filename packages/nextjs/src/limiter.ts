import type { CheckRoute, CostOption, LimiterOptions } from "@limitwell/http";
import type { Held, LimitMap, Refused, UnitsAt, WhoFrom } from "limitwell";
import type { NextRequest } from "next/server.js";

type Later<T> = T | Promise<T>;

type CallerAt<L extends LimitMap, Name extends keyof L> = ReturnType<
  NonNullable<WhoFrom<L, NextRequest>[Name]>
>;

/** Who is counted, for each limit that applies. The functions may be `async`, since Next.js finds a user only that way. */
export type WhoPerRequest<L extends LimitMap> = {
  readonly [Name in keyof L]?: (request: NextRequest) => Later<CallerAt<L, Name>>;
};

/** Without one, the caller gets ours. */
type OwnAnswer = Response | undefined;

export type NextLimiterOptions<L extends LimitMap> = LimiterOptions<
  L,
  (response: Response, request: NextRequest) => boolean,
  (refused: Refused<keyof L & string>, request: NextRequest) => Later<OwnAnswer>
>;

type RouteOptions<L extends LimitMap> = CostOption<L, NextRequest> & {
  /**
   * Go on also when the caller has already left, as a webhook should. Then `signal` doesn't fire when the caller leaves.
   * Default: false, the handler doesn't begin any more.
   */
  runWhenCallerLeft?: boolean;
};

/** Makes the functions that `route.ts` and `proxy.ts` export. */
export interface NextLimiter<L extends LimitMap> {
  /**
   * Limits whatever the `matcher` of `proxy.ts` names, in `export const proxy = limiter({ perVisitor })`. Answers only
   * whom it refuses. Not for slow work and failed attempts, since `proxy.ts` never learns when a route has ended.
   */
  <Who extends WhoPerRequest<L>>(
    who: CheckRoute<L, Who, "limiter"> & Who,
  ): (request: NextRequest) => Promise<Response | undefined>;
  /**
   * Limits one route, in `export const GET = limiter({ perUser }, async (request) => { … })`. The handler gets what
   * Next.js gives, and runs when there is room.
   */
  <Who extends WhoPerRequest<L>, Answer, Asked extends Request = NextRequest, Context = unknown>(
    who: CheckRoute<L, Who, "limiter"> & Who,
    handler: (request: Asked, context: Context) => Answer,
    options?: RouteOptions<L>,
  ): (request: Asked, context: Context) => Promise<Awaited<Answer> | Response>;
  /**
   * What this request holds: what is left, `setCost`, and a signal for when the caller leaves. Takes the request that the
   * handler gets. Absent for one that no limit has let in so far.
   */
  held(request: Request): Held<keyof L, UnitsAt<L, keyof L>> | undefined;
}
