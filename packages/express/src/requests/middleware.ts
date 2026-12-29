import {
  allPassed,
  hideFromRedirects,
  isCountedBefore,
  LimitedRequest,
  type Limiter,
  type Mark,
  OpenApp,
  RouteLimits,
} from "@limitwell/http";
import type { NextFunction, Request, Response } from "express";
import { openExchange } from "./express-exchange.js";

/** Express says nothing when an app closes. Whoever waits then is refused by `limits.close()`. */
const app = new OpenApp();

export function limitRequests(limiter: Limiter, mark: Mark) {
  const { adapter, options } = limiter;
  const onRoute = new RouteLimits(adapter, {}, [mark]);
  // In front of many routes, a 404 or a search that stops when its caller leaves is no attempt of anybody.
  const inFrontOfMany = new RouteLimits(adapter, mark.callers, [{ ...mark, callers: {} }]);
  onRoute.reportUncounted();

  return function limitwell(request: Request, response: Response, next: NextFunction): void {
    const route = request.route === undefined ? inFrontOfMany : onRoute;
    const before = allPassed.get(request);
    const limited = new LimitedRequest({
      limiter,
      request,
      reply: response,
      exchange: openExchange(request, response),
      route,
      app,
      isCounted: before && isCountedBefore(request, adapter, route),
    });
    if (options.showsEveryLimit) hideFromRedirects(request, response);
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
