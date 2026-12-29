import {
  allPassed,
  hideFromRedirects,
  isCountedBefore,
  LimitedRequest,
  type OpenApp,
  type RequestField,
} from "@limitwell/http";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { FieldCall } from "./graphql/field-call.js";
import { Operations } from "./graphql/operation.js";
import { readQuery } from "./graphql/sent-query.js";
import { type LimitedCall, RouteCall } from "./requests/limited-call.js";
import { findRaw, openExchange } from "./requests/nest-exchange.js";
import type { MayRun } from "./requests/on-nest.js";
import type { KnownRoute, KnownRoutes } from "./routes/known-routes.js";

/** Asks the limits when a request arrives, for every route of the app. */
export class AskOnArrival implements CanActivate {
  readonly #routes: KnownRoutes;
  readonly #calls: RequestField<LimitedCall>;
  readonly #app: OpenApp;
  readonly #operations: Operations;

  constructor(routes: KnownRoutes, calls: RequestField<LimitedCall>, app: OpenApp) {
    this.#routes = routes;
    this.#calls = calls;
    this.#app = app;
    this.#operations = new Operations(app);
  }

  canActivate(context: ExecutionContext): MayRun {
    const type = context.getType<string>();
    if (type !== "http" && type !== "graphql") return true;
    // Functions of the app that NestJS wraps are called "http" too, and bring neither a request nor a response.
    if (type === "http" && Object(context.getArgByIndex(1)) !== context.getArgByIndex(1))
      return true;
    const route = this.#routes.find(context);
    if (route.isFree) return true;
    return type === "http" ? this.#askRoute(context, route) : this.#askField(context, route);
  }

  #askRoute(context: ExecutionContext, route: KnownRoute): MayRun {
    const { limiter, limits } = route;
    const request = context.getArgByIndex<object>(0);
    const reply = context.getArgByIndex<object>(1);
    // A route may send its request on to the next one.
    const before = allPassed.get(request);
    const limited = new LimitedRequest({
      limiter,
      request,
      reply,
      exchange: openExchange(request, reply),
      route: limits,
      app: this.#app,
      isCounted: before && isCountedBefore(request, limiter.adapter, limits),
    });
    if (limiter.options.showsEveryLimit) hideFromRedirects(request, findRaw(reply));
    const call = new RouteCall(route, limited);
    this.#calls.set(request, call);
    const mayRun = call.arrive();
    // Later, or it would find itself among those that have counted.
    allPassed.set(request, { limited, before });
    return mayRun;
  }

  #askField(context: ExecutionContext, route: KnownRoute): MayRun {
    const sent = readQuery(context);
    const call = new FieldCall(route, sent, this.#operations);
    this.#calls.set(sent.info, call);
    return call.arrive();
  }
}
