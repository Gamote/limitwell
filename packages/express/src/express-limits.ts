import {
  checkOptions,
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
import type { ExpressOptions } from "./options.js";
import type { Protect } from "./protect.js";
import { describeHeld } from "./requests/held.js";
import { limitRequests } from "./requests/middleware.js";
import { onExpress } from "./requests/on-express.js";

/**
 * Connects your limits to an Express app. What it gives makes middleware, which asks before each request, refuses with an
 * answer when there is no room, and gives back what the request held once its answer is out, also when the caller left first.
 *
 * As with every middleware, the order of the lines counts: it limits what stands below it.
 *
 * ```ts
 * const limits = defineLimits({ perAddress: rate(100, { minutes: 1 }) });
 * const protect = expressLimits(limits);
 * app.use(protect({ perAddress: (req) => addressKey(req.ip) }));
 * ```
 */
export function expressLimits<const L extends LimitMap>(
  limits: Limits<L>,
  ...[options]: HasFailures<L, keyof L> extends true
    ? [options: ExpressOptions<L>]
    : [options?: ExpressOptions<L>]
): Protect<L> {
  return createProtect(findAdapter(limits, "expressLimits"), options) as unknown as Protect<L>;
}

function createProtect(adapter: Adapter, given: unknown) {
  const options = checkOptions(adapter, given, "expressLimits", onExpress.advice);
  if (options.showsEveryLimit) refuseSameNames([adapter]);
  const limiter: Limiter = { adapter, options, framework: onExpress };
  const unused = findUnusedLimits(adapter);
  unused.tellLater();

  function protect(who: Readonly<Record<string, unknown>>, more?: unknown, next?: unknown) {
    if (typeof next === "function")
      throw new LimitError(
        "`protect` limits nothing without its limits. Write `app.use(protect({ perUser: (req) => req.user.id }))`",
      );
    const mark = readMark(adapter, who, more, "protect");
    // No other line gives it a limit, so an option alone does nothing.
    if (Object.keys(mark.callers).length === 0) throw makeEmptyError(adapter, "protect");
    unused.addNamed(mark.callers);
    return limitRequests(limiter, mark);
  }

  return Object.assign(protect, { held: (req: Request) => describeHeld(req, adapter) });
}
