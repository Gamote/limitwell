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
import type { Request } from "express";
import { type HasFailures, LimitError, type LimitMap, type Limits } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import type { ExpressLimiter } from "./limiter.js";
import type { ExpressLimiterOptions } from "./options.js";
import { limitRequests } from "./requests/middleware.js";
import { onExpress } from "./requests/on-express.js";

/**
 * Puts your limits in front of the routes of an Express app. The limiter makes middleware, which asks before each request,
 * refuses with an answer when there is no room, and gives back what the request held once its answer is out, also when the
 * caller left first.
 *
 * As with every middleware, the order of the lines counts: it limits what stands below it.
 *
 * ```ts
 * const limits = defineLimits({ perAddress: rate(100, { minutes: 1 }) });
 * const limiter = expressLimiter(limits);
 * app.use(limiter({ perAddress: (req) => addressKey(req.ip) }));
 * ```
 */
export function expressLimiter<const L extends LimitMap>(
  limits: Limits<L>,
  ...[options]: HasFailures<L, keyof L> extends true
    ? [options: ExpressLimiterOptions<L>]
    : [options?: ExpressLimiterOptions<L>]
): ExpressLimiter<L> {
  return createLimiter(
    findAdapter(limits, "expressLimiter"),
    options,
  ) as unknown as ExpressLimiter<L>;
}

function createLimiter(adapter: Adapter, given: unknown) {
  const options = checkOptions(adapter, given, "expressLimiter", onExpress.advice);
  if (options.showsEveryLimit) refuseSameNames([adapter]);
  const limiter: Limiter = { adapter, options, framework: onExpress };
  const unused = findUnusedLimits(adapter);
  unused.tellLater();

  function makeMiddleware(who: Readonly<Record<string, unknown>>, more?: unknown, next?: unknown) {
    if (typeof next === "function")
      throw new LimitError(
        "`limiter` limits nothing without its limits. Write `app.use(limiter({ perUser: (req) => req.user.id }))`",
      );
    const mark = readMark(adapter, who, more, "limiter", onExpress.advice);
    // No other line gives it a limit, so an option alone does nothing.
    if (Object.keys(mark.callers).length === 0)
      throw makeEmptyError(adapter, "limiter", onExpress.advice);
    unused.addNamed(mark.callers);
    return limitRequests(limiter, mark);
  }

  return Object.assign(makeMiddleware, { held: (req: Request) => describeAllHeld(req, adapter) });
}
