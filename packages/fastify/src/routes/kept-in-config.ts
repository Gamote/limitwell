import type { RouteOptions } from "fastify";

const kept = new WeakMap<RouteOptions, Record<symbol, unknown>>();

/**
 * Puts something into the `config` of a route, where every request finds it, and puts it there again when another plugin
 * replaces the `config` later.
 */
export function keepInConfig(route: RouteOptions, key: symbol, value: unknown): void {
  const ours = kept.get(route) ?? guardConfig(route);
  ours[key] = value;
  route.config = { ...route.config };
}

function guardConfig(route: RouteOptions): Record<symbol, unknown> {
  const ours: Record<symbol, unknown> = {};
  let { config } = route;
  Object.defineProperty(route, "config", {
    configurable: true,
    enumerable: true,
    get: () => config,
    set: (replaced: RouteOptions["config"]) => {
      config = { ...replaced, ...ours };
    },
  });
  kept.set(route, ours);
  return ours;
}
