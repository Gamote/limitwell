import {
  allShown,
  hasFailed,
  isAttempt,
  LimitedRequest,
  type Limiter,
  type MayGoOn,
  type OpenApp,
  type RequestField,
  reportUnlimitedFailure,
} from "@limitwell/http";
import type {
  FastifyInstance,
  FastifyRequest,
  HookHandlerDoneFunction,
  onSendHookHandler,
  preHandlerHookHandler,
  preParsingHookHandler,
  RouteOptions,
} from "fastify";
import { LimitKind } from "limitwell";
import { KnownRoutes } from "../routes/known-routes.js";
import { findScope } from "../routes/scope.js";
import {
  allExchanges,
  askForOwnReplies,
  goesOnTooEarly,
  openExchange,
} from "./fastify-exchange.js";
import { readError } from "./read-error.js";

export type LimitedRequests = RequestField<LimitedRequest>;

/** Puts a limiter between the requests of an app and its routes. */
export function addHooks(
  app: FastifyInstance,
  limiter: Limiter,
  requests: LimitedRequests,
  openApp: OpenApp,
): void {
  const { adapter } = limiter;
  const routes = new KnownRoutes(adapter, limiter.framework.ip);
  const isEarly = goesOnTooEarly(app);
  // Fastify asks for this, so that all requests keep the same shape.
  for (const { key } of [requests, allExchanges, allShown])
    if (!app.hasRequestDecorator(key)) app.decorateRequest(key, null);
  askForOwnReplies(app);

  app.addHook("onRoute", function (route) {
    const hook: preHandlerHookHandler = (request, _reply, done) => {
      const limited = requests.get(request);
      goOn(limited?.beginHandler(), done);
    };
    if (routes.add(route, this, hook)) wrapRoute(route, hook, { requests, isEarly });
  });
  app.addHook("onReady", (done) => {
    routes.tellAll();
    done();
  });
  app.addHook("preClose", (done) => {
    openApp.close();
    done();
  });

  app.addHook("onRequest", (request, reply, done) => {
    const route = routes.find(request) ?? findScope(request.server, adapter)?.otherRoutes;
    if (route === undefined || route.all.length === 0) return done();
    const exchange = openExchange(request, reply);
    const limited = new LimitedRequest({ limiter, request, reply, exchange, route, app: openApp });
    requests.set(request, limited);
    goOn(limited.arrive(), done);
  });
  app.addHook("preParsing", (request, _reply, body, done) => {
    const limited = requests.get(request);
    if (limited === undefined) return done();
    const mayGoOn = limited.beginBody(body);
    const readsNow = mayGoOn === true && !hasHooksBehind(limited, request);
    goOn(readsNow ? limited.readBody(body) : mayGoOn, done);
  });
  app.addHook("preValidation", (request, _reply, done) => {
    const limited = requests.get(request);
    goOn(limited?.endBody(), done);
  });
  app.addHook("preHandler", (request, _reply, done) => {
    const limited = requests.get(request);
    if (limited === undefined || hasHooksBehind(limited, request)) return done();
    goOn(limited.beginHandler(), done);
  });
  if (limiter.options.showsEveryLimit)
    app.addHook("onSend", (request, reply, _payload, done) => {
      allShown.get(request)?.hideFromRedirect(reply.statusCode);
      done();
    });
  if ([...adapter.kinds.values()].includes(LimitKind.FAILURES))
    addHooksForAttempts(app, limiter, requests, routes);
}

/**
 * Does the plugin have hooks behind all others for this request? Not on a route from before the plugin, and not when the
 * app has sent the request on to its handler for addresses that lead nowhere.
 */
function hasHooksBehind({ route }: LimitedRequest, { is404 }: FastifyRequest): boolean {
  return route.isSeen && !is404;
}

function addHooksForAttempts(
  app: FastifyInstance,
  limiter: Limiter,
  requests: LimitedRequests,
  routes: KnownRoutes,
): void {
  app.addHook("onError", (request, _reply, error, done) => {
    allExchanges.get(request)?.meetError(readError(error));
    done();
  });
  // An earlier hook of the app has answered, so this limiter never met the request.
  app.addHook("onResponse", (request, reply, done) => {
    if (requests.get(request) === undefined) {
      const route = routes.find(request) ?? findScope(request.server, limiter.adapter)?.otherRoutes;
      const attempts = route?.all.filter(isAttempt) ?? [];
      if (attempts.length > 0 && hasFailed(limiter, request, reply))
        reportUnlimitedFailure(limiter, request, attempts);
    }
    done();
  });
}

/** Asks after every other hook of the route, sees its body begin and its handler end, and sees what is sent in the end. */
function wrapRoute(
  route: RouteOptions,
  hook: preHandlerHookHandler,
  { requests, isEarly }: { requests: LimitedRequests; isEarly: boolean },
): void {
  const { preParsing = [], preHandler = [], onSend = [], handler } = route;
  const readBody: preParsingHookHandler = (request, _reply, body, done) => {
    const limited = requests.get(request);
    goOn(limited?.readBody(body), done);
  };
  route.preParsing = [...[preParsing].flat(), readBody];
  route.preHandler = [...[preHandler].flat(), hook];
  route.onSend = [...[onSend].flat(), finishAnswer];
  route.handler = function (request, reply) {
    const run = () => handler.call(this, request, reply);
    const limited = requests.get(request);
    if (limited === undefined) return run();
    const given = limited.handle(run);
    if (isEarly) allExchanges.get(request)?.leaveOutEmptyAnswer(given);
    return given;
  };
}

/** The last hook behind an answer. */
const finishAnswer: onSendHookHandler = (request, _reply, payload, done) => {
  const exchange = allExchanges.get(request);
  // Over HTTP/2, Fastify writes a large answer in pieces, only as fast as its caller reads, although all of it is there.
  const isWhole = typeof payload === "string" || Buffer.isBuffer(payload);
  if (isWhole && request.raw.httpVersionMajor === 2) exchange?.handOver();
  exchange?.watchSent(payload);
  // Fastify takes the status out of a web `Response` only now.
  done();
  exchange?.workOut();
};

/** The next hook runs only when the request may go on. An error of `refuse` goes to the error handler of the app. */
function goOn(mayGoOn: MayGoOn = true, done: HookHandlerDoneFunction): void {
  if (mayGoOn === true) done();
  else if (mayGoOn !== false)
    mayGoOn.then(
      (may) => {
        if (may) done();
      },
      (error) => done(error),
    );
}
