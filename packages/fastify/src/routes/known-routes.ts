import { type NameCaller, RouteLimits } from "@limitwell/http";
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler, RouteOptions } from "fastify";
import type { Adapter } from "limitwell/adapter";
import { keepInConfig } from "./kept-in-config.js";
import { findMarks } from "./marks.js";
import { addRoute, findScope } from "./scope.js";

/** The routes that a plugin has met, each with the limits that it has to pass. */
export class KnownRoutes {
  readonly #adapter: Adapter;
  readonly #ip: NameCaller;
  readonly #inConfig = Symbol("limitwell.route");
  /** By the hook that the plugin puts on each. */
  readonly #routes = new Map<unknown, KnownRoute>();

  constructor(adapter: Adapter, ip: NameCaller) {
    this.#adapter = adapter;
    this.#ip = ip;
  }

  /**
   * Answers whether the route is new. A copy that another plugin adds under a second address carries the hook of its
   * original already, and has the same limits.
   */
  add(route: RouteOptions, scope: FastifyInstance, hook: preHandlerHookHandler): boolean {
    const marks = findMarks(route);
    for (const mark of marks) if (mark.adapter === this.#adapter) mark.wasSeen = true;
    const original = [route.preHandler ?? []]
      .flat()
      .map((other) => this.#routes.get(other))
      .find((known) => known !== undefined);
    const read = () => {
      const callers = findScope(scope, this.#adapter)?.callers ?? {};
      return new RouteLimits(this.#adapter, this.#ip, callers, marks);
    };
    const known = original ?? new KnownRoute(route, scope, read);
    keepInConfig(route, this.#inConfig, known);
    if (original === undefined) this.#routes.set(hook, known);
    return original === undefined;
  }

  /** Absent for a route from before the plugin, and for an address that leads nowhere. */
  find({ routeOptions }: FastifyRequest): RouteLimits | undefined {
    const known: unknown = Reflect.get(routeOptions.config ?? {}, this.#inConfig);
    return known instanceof KnownRoute ? known.limits : undefined;
  }

  /** Once the app is ready. Fastify adds a route for HEAD to every GET, and that one has nothing to say of its own. */
  tellAll(): void {
    const told = new Map<string, string>();
    for (const { methods, url, limits, scope } of this.#routes.values()) {
      addRoute(findScope(scope, this.#adapter), `${methods[0]} ${url}`);
      const names = limits.all.map((limit) => limit.name);
      for (const method of methods) {
        if (method === "HEAD" && told.get(url) === names.join()) continue;
        if (method === "GET") told.set(url, names.join());
        limits.tell(`${method} ${url}`);
      }
    }
  }
}

class KnownRoute {
  readonly methods: readonly string[];
  readonly url: string;
  readonly scope: FastifyInstance;
  readonly #read: () => RouteLimits;
  #limits: RouteLimits | undefined;

  constructor({ method, url }: RouteOptions, scope: FastifyInstance, read: () => RouteLimits) {
    this.methods = [method].flat();
    this.url = url;
    this.scope = scope;
    this.#read = read;
  }

  /** Read at the first use: the plugin can be registered once more in the scope of a route, below it. */
  get limits(): RouteLimits {
    this.#limits ??= this.#read();
    return this.#limits;
  }
}
