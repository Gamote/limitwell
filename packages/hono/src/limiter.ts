import type { CheckRoute, CostOption, LimiterOptions } from "@limitwell/http";
import type { Context, MiddlewareHandler, ValidationTargets } from "hono";
import type { Held, LimitMap, Refused, UnitsAt, WhoFrom } from "limitwell";

// biome-ignore lint/suspicious/noExplicitAny: Hono's own word for this, and with `unknown` no app could name its own.
type Any = any;

/** What the validators above have read. */
type AnyInput = Record<keyof ValidationTargets, Any>;

/** Of any app and any route: with its own variables, parameters and validated input. */
export type AnyContext = Context<Any, Any, { in: AnyInput; out: AnyInput }>;

/** Who is counted, for each limit that applies. */
export type WhoPerRequest<L extends LimitMap> = WhoFrom<L, AnyContext>;

/** Without one, the caller gets ours. */
type OwnAnswer = Response | undefined;

export type HonoLimiterOptions<L extends LimitMap> = LimiterOptions<
  L,
  (c: AnyContext) => boolean,
  (refused: Refused<keyof L & string>, c: AnyContext) => OwnAnswer | Promise<OwnAnswer>
>;

type RouteOptions<L extends LimitMap> = CostOption<L, AnyContext> & {
  /**
   * Go on also when the caller has already left, as a webhook should. Then `signal` doesn't fire when the caller leaves.
   * Default: false, nothing below runs any more.
   */
  runWhenCallerLeft?: boolean;
};

/** Makes the middleware that limits what stands below it. */
export interface HonoLimiter<L extends LimitMap> {
  /**
   * Limits everything below it in `app.use(limiter({ perUser }))`, and one route in
   * `app.get("/export", limiter({ exports }), handler)`. When a request meets the same limit more than once, it counts
   * once for the same caller, and a `cost` of the later one comes on top.
   */
  <Who extends WhoPerRequest<L>>(
    who: CheckRoute<L, Who, "limiter"> & Who,
    options?: RouteOptions<L>,
  ): MiddlewareHandler;
  /**
   * What this request holds: what is left, `setCost`, and a signal for when the caller leaves. Absent for a request that no
   * limit has let in so far.
   */
  held(c: AnyContext): Held<keyof L, UnitsAt<L, keyof L>> | undefined;
}
