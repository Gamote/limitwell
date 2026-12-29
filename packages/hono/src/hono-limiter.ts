import {
  checkOptions,
  describeAllHeld,
  findAdapter,
  findUnusedLimits,
  type Limiter,
  makeEmptyError,
  readMark,
  refuseSameNames,
} from "@limitwell/http";
import type { Context } from "hono";
import { type HasFailures, LimitError, type LimitMap, type Limits } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import type { HonoLimiter, HonoLimiterOptions } from "./limiter.js";
import { limitRequests } from "./requests/middleware.js";
import { onHono } from "./requests/on-hono.js";

/**
 * Puts your limits in front of the routes of a Hono app. The limiter makes middleware, which asks before each request,
 * refuses with an answer when there is no room, and gives back what the request held once its answer is out, also when the
 * caller left first.
 *
 * As with every middleware, the order of the lines counts: it limits what stands below it.
 *
 * ```ts
 * const limits = defineLimits({ perAddress: rate(100, { minutes: 1 }) });
 * const limiter = honoLimiter(limits);
 * app.use(limiter({ perAddress: (c) => addressKey(getConnInfo(c).remote.address) }));
 * ```
 */
export function honoLimiter<const L extends LimitMap>(
  limits: Limits<L>,
  ...[options]: HasFailures<L, keyof L> extends true
    ? [options: HonoLimiterOptions<L>]
    : [options?: HonoLimiterOptions<L>]
): HonoLimiter<L> {
  return createLimiter(findAdapter(limits, "honoLimiter"), options) as unknown as HonoLimiter<L>;
}

function createLimiter(adapter: Adapter, given: unknown) {
  const options = checkOptions(adapter, given, "honoLimiter", onHono.advice);
  if (options.showsEveryLimit) refuseSameNames([adapter]);
  const limiter: Limiter = { adapter, options, framework: onHono };
  const unused = findUnusedLimits(adapter);
  let hasBegun = false;
  /** With the first request, since Cloudflare allows no timer before that. */
  const begin = () => {
    if (!hasBegun) unused.tellLater();
    hasBegun = true;
  };

  function makeMiddleware(who: Readonly<Record<string, unknown>>, more?: unknown) {
    if (typeof more === "function")
      throw new LimitError(
        '`limiter` limits nothing without its limits. Write `app.use(limiter({ perUser: (c) => c.get("user").id }))`',
      );
    const mark = readMark(adapter, who, more, "limiter", onHono.advice);
    // No other line gives it a limit, so an option alone does nothing.
    if (Object.keys(mark.callers).length === 0)
      throw makeEmptyError(adapter, "limiter", onHono.advice);
    unused.addNamed(mark.callers);
    return limitRequests(limiter, mark, begin);
  }

  return Object.assign(makeMiddleware, { held: (c: Context) => describeAllHeld(c, adapter) });
}
