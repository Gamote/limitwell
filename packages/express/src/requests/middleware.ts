import {
  allShown,
  isSameCaller,
  LimitedRequest,
  type Limiter,
  type Mark,
  OpenApp,
  RequestField,
  type RouteLimit,
  RouteLimits,
  wrapMethod,
} from "@limitwell/http";
import type { NextFunction, Request, Response } from "express";
import type { Adapter } from "limitwell/adapter";
import { openExchange } from "./express-exchange.js";

/** What a request has met on its way. Not a list: V8 may keep one past its request, and with it all that is in it. */
interface Passed {
  readonly limited: LimitedRequest;
  readonly before: Passed | undefined;
}

const allPassed = new RequestField<Passed>("limitwell.passed");

/** Express says nothing when an app closes. Whoever waits then is refused by `limits.close()`. */
const app = new OpenApp();

/** What this request has met of one limiter, in this order. */
export function listPassed(request: Request, adapter: Adapter): readonly LimitedRequest[] {
  const found: LimitedRequest[] = [];
  for (let passed = allPassed.get(request); passed !== undefined; passed = passed.before)
    if (passed.limited.limiter.adapter === adapter) found.unshift(passed.limited);
  return found;
}

export function limitRequests(limiter: Limiter, mark: Mark) {
  const { adapter, options } = limiter;
  const onRoute = new RouteLimits(adapter, {}, [mark]);
  // In front of many routes, a 404 or a search that stops when its caller leaves is no attempt of anybody.
  const inFrontOfMany = new RouteLimits(adapter, mark.callers, [{ ...mark, callers: {} }]);
  onRoute.reportUncounted();

  return function limitwell(request: Request, response: Response, next: NextFunction): void {
    const route = request.route === undefined ? inFrontOfMany : onRoute;
    const before = allPassed.get(request);
    const isCounted = (limit: RouteLimit, caller: unknown) =>
      !(route.hasCost && limit.unit !== undefined) &&
      listPassed(request, adapter).some(
        ({ counted = {} }) =>
          Object.hasOwn(counted, limit.name) && isSameCaller(counted[limit.name], caller),
      );
    const limited = new LimitedRequest({
      limiter,
      request,
      reply: response,
      exchange: openExchange(request, response),
      route,
      app,
      isCounted: before && isCounted,
    });
    if (options.showsEveryLimit && !hasMetShown(before)) hideFromRedirects(request, response);
    // Nobody can tell when what runs below ends, so the request is over with its answer.
    const goOn = () => void limited.handle(() => void next());
    const mayGoOn = limited.arrive();
    // Later, or it would find itself among those that have counted.
    allPassed.set(request, { limited, before });
    if (mayGoOn === true) goOn();
    else if (mayGoOn !== false)
      mayGoOn.then((may) => {
        if (may) goOn();
      }, next);
  };
}

/** Has a line above seen to redirects already? */
function hasMetShown(passed: Passed | undefined): boolean {
  if (passed === undefined) return false;
  return passed.limited.limiter.options.showsEveryLimit || hasMetShown(passed.before);
}

/** A client that sees how little is left might not follow one. */
function hideFromRedirects(request: Request, response: Response): void {
  response.writeHead = wrapMethod(response.writeHead, (writeHead) => (status, ...more) => {
    allShown.get(request)?.hideFromRedirect(status);
    return Reflect.apply(writeHead, response, [status, ...more]);
  });
}
