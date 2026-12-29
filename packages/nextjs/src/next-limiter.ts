import {
  checkOptions,
  describeAllHeld,
  findAdapter,
  makeEmptyError,
  readMark,
  refuseSameNames,
} from "@limitwell/http";
import { type HasFailures, LimitError, type LimitMap, type Limits } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import type { NextRequest } from "next/server.js";
import type { NextLimiter, NextLimiterOptions } from "./limiter.js";
import { type Handler, limitHandler } from "./requests/limit-handler.js";
import type { NextExchange } from "./requests/next-exchange.js";
import { onNext } from "./requests/on-next.js";

/**
 * Puts your limits in front of the routes of a Next.js app. The limiter asks before each request, refuses with an answer
 * when there is no room, and gives back what the request held once its answer is out, also when the caller left first.
 *
 * ```ts
 * // lib/limits.ts
 * const limits = defineLimits({ perVisitor: rate(100, { minutes: 1 }) });
 * export const limiter = nextLimiter(limits);
 *
 * // app/api/things/route.ts
 * export const GET = limiter({ perVisitor: byAddress }, async () => Response.json(["a thing"]));
 * ```
 */
export function nextLimiter<const L extends LimitMap>(
  limits: Limits<L>,
  ...[options]: HasFailures<L, keyof L> extends true
    ? [options: NextLimiterOptions<L>]
    : [options?: NextLimiterOptions<L>]
): NextLimiter<L> {
  return createLimiter(findAdapter(limits, "nextLimiter"), options) as unknown as NextLimiter<L>;
}

function createLimiter(adapter: Adapter, given: unknown) {
  const { advice } = onNext;
  const options = checkOptions(adapter, given, "nextLimiter", advice);
  if (options.showsEveryLimit) refuseSameNames([adapter]);
  const failed = (request: object, reply: object) =>
    options.failed((reply as NextExchange).judged, request);

  function limit(who: Readonly<Record<string, unknown>>, handler?: unknown, more?: unknown) {
    if (handler !== undefined && typeof handler !== "function")
      throw new LimitError(
        "After its limits, `limiter` takes your handler, and options come last: export const GET = limiter({ perUser: byUser }, async (request) => { … }, { cost: { tokens: 5 } })",
      );
    const mark = readMark(adapter, who, more, "limiter", advice);
    // No other line gives it a limit, so an option alone does nothing.
    if (Object.keys(mark.callers).length === 0) throw makeEmptyError(adapter, "limiter", advice);
    return limitHandler(
      { adapter, options: { ...options, failed } },
      mark,
      handler as Handler | undefined,
    );
  }

  return Object.assign(limit, {
    held: (request: NextRequest) => describeAllHeld(request, adapter),
  });
}
