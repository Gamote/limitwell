import type { IncomingMessage, ServerResponse } from "node:http";
import type { CheckRoute, CostOption } from "@limitwell/http";
import type { Request } from "express";
import type { Held, LimitMap, UnitsAt, WhoFrom } from "limitwell";

/** Who is counted, for each limit that applies. */
export type WhoPerRequest<L extends LimitMap> = WhoFrom<L, Request>;

type RouteOptions<L extends LimitMap> = CostOption<L, Request> & {
  /**
   * Go on also when the caller has already left, as a webhook should. Then `signal` doesn't fire when the caller leaves.
   * Default: false, nothing below runs any more.
   */
  runWhenCallerLeft?: boolean;
};

/** It names only what Node has, so an app may have the types of Express 4 or 5, and requests with fields of its own. */
export type Middleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (error?: unknown) => void,
) => void;

/** Makes the middleware that limits what stands below it. */
export interface ExpressLimiter<L extends LimitMap> {
  /**
   * Limits everything below it in `app.use(limiter({ perUser }))`, and one route in
   * `app.get("/export", limiter({ exports }), handler)`. When a request meets the same limit more than once, it counts
   * once for the same caller, and a `cost` of the later one comes on top.
   */
  <Who extends WhoPerRequest<L>>(
    who: CheckRoute<L, Who, "limiter"> & Who,
    options?: RouteOptions<L>,
  ): Middleware;
  /**
   * What this request holds: what is left, `setCost`, and a signal for when the caller leaves. Absent for a request that no
   * limit has let in so far.
   */
  held(req: IncomingMessage): Held<keyof L, UnitsAt<L, keyof L>> | undefined;
}
