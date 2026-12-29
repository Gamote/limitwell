import type { Callers, OpenApp, RouteLimits } from "@limitwell/http";
import type { FastifyInstance } from "fastify";
import type { Adapter } from "limitwell/adapter";

/** What holds for every route that is registered together, with what holds around them. */
export interface Scope {
  /** The plugin that was registered. */
  readonly plugin: object;
  readonly app: OpenApp;
  /** Do the headers name each of these limits? */
  readonly showsEveryLimit: boolean;
  readonly callers: Callers;
  /** For requests to a route from before the limiter, and to addresses that lead nowhere. */
  readonly otherRoutes: RouteLimits;
  /** What holds around it. */
  readonly outer: Scope | undefined;
  /** The outermost scope in which the limiter stood when it was registered here. */
  readonly outermost: FastifyInstance;
  /** Of those that the limiter met here, or in a scope inside. Known once the app is ready. */
  firstRoute: string | undefined;
}

const scopes = Symbol("limitwell.scopes");

interface WithScopes {
  /** What was registered at this very scope. A later look outwards finds what has come around it since. */
  [scopes]?: Map<Adapter, Scope>;
}

/** Fastify lets every inner scope inherit from its outer one, and so this finds the innermost. */
export function findScope(app: FastifyInstance, adapter: Adapter): Scope | undefined {
  for (let around = app as WithScopes; around !== null; around = Object.getPrototypeOf(around)) {
    const scope = around[scopes]?.get(adapter);
    if (scope !== undefined) return scope;
  }
  return undefined;
}

/** One for each limiter that holds for this part of the app, the outermost first. */
export function listAdapters(app: FastifyInstance): readonly Adapter[] {
  const all: Adapter[] = [];
  for (let around = app as WithScopes; around !== null; around = Object.getPrototypeOf(around))
    all.unshift(...(around[scopes]?.keys() ?? []));
  return [...new Set(all)];
}

/** A route is here, and so it is in every scope around. */
export function addRoute(scope: Scope | undefined, route: string): void {
  for (let around = scope; around !== undefined; around = around.outer) around.firstRoute ??= route;
}

export function enterScope(app: FastifyInstance, adapter: Adapter, scope: Scope): void {
  if (!Object.hasOwn(app, scopes)) (app as WithScopes)[scopes] = new Map();
  (app as WithScopes)[scopes]?.set(adapter, scope);
}
