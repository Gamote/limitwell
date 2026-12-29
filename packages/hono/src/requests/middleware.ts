import {
  allPassed,
  isAttempt,
  isCountedBefore,
  LimitedRequest,
  type Limiter,
  type Mark,
  OpenApp,
  RouteLimits,
} from "@limitwell/http";
import type { Context, MiddlewareHandler, Next } from "hono";
import { LimitKind, NoticeCode } from "limitwell";
import {
  findExchange,
  type HonoExchange,
  hasOpenedWebSocket,
  openExchange,
} from "./hono-exchange.js";
import { isInFrontOfMany } from "./this-route.js";

/** Hono says nothing when an app closes. Whoever waits then is refused by `limits.close()`. */
const app = new OpenApp();

/** `begin` is called with each request, and means the first one. */
export function limitRequests(limiter: Limiter, mark: Mark, begin: () => void): MiddlewareHandler {
  const { adapter, framework } = limiter;
  const onRoute = new RouteLimits(adapter, {}, [mark]);
  // In front of many routes, a 404 or a search that stops when its caller leaves is no attempt of anybody.
  const inFrontOfMany = new RouteLimits(adapter, mark.callers, [{ ...mark, callers: {} }]);
  const countsAttempts = onRoute.all.some(isAttempt);
  const holdsPlace = onRoute.all.some(({ kind }) => kind === LimitKind.CONCURRENCY);
  onRoute.reportUncounted();

  async function pass(
    c: Context,
    next: Next,
    exchange: HonoExchange,
  ): Promise<Response | undefined> {
    const route = countsAttempts && isInFrontOfMany(c) ? inFrontOfMany : onRoute;
    const before = allPassed.get(c);
    const limited = new LimitedRequest({
      limiter,
      request: c,
      reply: c,
      exchange,
      route,
      app,
      isCounted: before && isCountedBefore(c, adapter, route),
    });
    const mayGoOn = limited.arrive();
    // Later, or it would find itself among those that have counted.
    allPassed.set(c, { limited, before });
    if (mayGoOn !== true && !(await mayGoOn)) return c.res;
    const run = holdsPlace ? () => runWithPlace(c, next, exchange) : next;
    await limited.handle(countsAttempts ? () => run().then(() => limited.judge()) : run);
    return undefined;
  }

  async function runWithPlace(c: Context, next: Next, exchange: HonoExchange): Promise<void> {
    // Before it runs, since Deno lets nobody read a request that has become a WebSocket.
    const route = asksForWebSocket(c) ? framework.routeName(c) : undefined;
    await next();
    exchange.expectBody();
    if (route !== undefined && hasOpenedWebSocket(c))
      adapter.notice({
        code: NoticeCode.WORK_END_NOT_SEEN,
        route,
        message:
          "it opened a WebSocket, and Hono doesn't tell when that closes, so its place went at once. Take the place with `limits.hold()` in `onOpen`, and end it in `onClose`",
      });
  }

  return async function limitwell(c, next): Promise<Response | undefined> {
    begin();
    const known = findExchange(c);
    if (known !== undefined) return pass(c, next, known);
    const exchange = openExchange(c);
    try {
      return await pass(c, next, exchange);
    } catch (error) {
      // Hono 4 asks no error handler about what is no `Error`, and the server answers it with this.
      c.res = c.body(null, 500);
      throw error;
    } finally {
      await exchange.finish();
    }
  };
}

function asksForWebSocket({ req }: Context): boolean {
  return req.header("upgrade")?.toLowerCase() === "websocket";
}
