import type { CheckRoute, CostOption } from "@limitwell/http";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { Held, LimitMap, UnitsAt, WhoFrom } from "limitwell";

/** Who is counted, for each limit that applies. */
export type WhoPerRequest<L extends LimitMap> = WhoFrom<L, FastifyRequest>;

/**
 * A `cost` that reads the body is written `beforeHandler((request) => ...)`. A rate is asked on arrival, so its cost stays
 * counted when open work refuses the same request later: with a large cost, put the rate in `beforeHandler` too.
 */
type RouteOptions<L extends LimitMap> = CostOption<L, FastifyRequest> & {
  /**
   * Run the handler also when the caller has already left, as a webhook should. Then `signal` doesn't fire when the
   * caller leaves. Default: false, the handler isn't started. It holds for the route: with several limiters, one says it.
   * A body that nobody has begun to read when the caller leaves is lost, and then the handler isn't started either. So let
   * hooks that take time run after the body is read, such as at `preHandler`.
   * Register the limiter above every hook that takes time, since a caller who has left has no address any more.
   */
  runWhenCallerLeft?: boolean;
};

/** The request of any app: its other types differ over HTTP/2, or with a type provider. */
type AnyRequest = Pick<FastifyRequest, "id" | "server">;

/**
 * The mark of a route. Pass it as the options of the route, or spread it to add others:
 * `{ ...limiter.route({ login: byAddress }), schema }`. It travels under a symbol of its own, so nothing beside it replaces it,
 * and several marks on one route add up, whether they come from one limiter or from several.
 */
export interface Route {
  /** Not used. Fastify's types refuse an object that has no property in common with the options of a route. */
  readonly prefixTrailingSlash?: never;
}

/** A plugin that limits every route of the scope it is registered in, with what marks single routes. */
export interface FastifyLimiter<L extends LimitMap> extends FastifyPluginAsync<WhoPerRequest<L>> {
  /**
   * Limits for one route, besides the ones registered for all. It only marks the route, so
   * `await app.register(limiter)` has to stand above it, in the same scope or outside. When it stands below, or the
   * `await` is missing, the app doesn't start. When it is never registered, that is only reported. For a limit that is
   * registered for all, the route's own function names the caller, so `{ perUser: () => skip }` leaves it out here.
   */
  route<Who extends WhoPerRequest<L>>(who: CheckRoute<L, Who, "limiter.route"> & Who): Route;
  /**
   * Limits for one route, with options. `await app.register(limiter)` has to stand above it, as without options. An
   * option holds for the limits that are registered for all too, so here `who` may name none:
   * `limiter.route({}, { cost: { credits: 5 } })`.
   */
  route(who: WhoPerRequest<L>, options: RouteOptions<L> | undefined): Route;
  /** This route is never limited. */
  readonly skip: Route;
  /**
   * What this request holds: what is left, `setCost`, and a signal for when the caller leaves. In the handler it is
   * absent only on a route without limits. In a hook it holds what has been asked so far, and `setCost` holds also
   * for limits that are asked later.
   */
  held(request: AnyRequest): Held<keyof L, UnitsAt<L, keyof L>> | undefined;
}
