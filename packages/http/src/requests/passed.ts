import type { Adapter } from "limitwell/adapter";
import { isSameCaller } from "../callers/same-caller.js";
import type { RouteLimit, RouteLimits } from "../routes/route-limits.js";
import type { LimitedRequest } from "./limited-request.js";
import { RequestField } from "./request-field.js";

/** What a request has met on its way. Not a list: V8 may keep one past its request, and with it all that is in it. */
export interface Passed {
  readonly limited: LimitedRequest;
  readonly before: Passed | undefined;
}

/** For a framework in which one request can meet several limiters, or one of them more than once. */
export const allPassed = new RequestField<Passed>("limitwell.passed");

/** What this request has met of one limiter, in this order. */
export function listPassed(request: object, adapter: Adapter): readonly LimitedRequest[] {
  const found: LimitedRequest[] = [];
  for (let passed = allPassed.get(request); passed !== undefined; passed = passed.before)
    if (passed.limited.limiter.adapter === adapter) found.unshift(passed.limited);
  return found;
}

/** Has the request counted for this caller already, further up? A route that names a cost of its own adds it. */
export function isCountedBefore(request: object, adapter: Adapter, route: RouteLimits) {
  return (limit: RouteLimit, caller: unknown): boolean =>
    !(route.hasCost && limit.unit !== undefined) &&
    listPassed(request, adapter).some(
      ({ counted = {} }) =>
        Object.hasOwn(counted, limit.name) && isSameCaller(counted[limit.name], caller),
    );
}
