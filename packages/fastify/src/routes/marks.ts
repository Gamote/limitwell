import type { Mark } from "@limitwell/http";
import type { RouteOptions } from "fastify";
import { LimitError } from "limitwell";

/** A mark on its way to a route. */
export interface RouteMark extends Mark {
  /** Has a plugin met a route that carries it? */
  wasSeen: boolean;
}

const known = new WeakSet<object>();

/** Each mark has a symbol of its own, so nothing that is spread beside it replaces it, not even another mark. */
export function putOnRoute(mark: RouteMark): object {
  known.add(mark);
  return { [Symbol("limitwell.mark")]: mark };
}

const uncalled = Symbol("limitwell.uncalled");

/** `{ ...protect.route }` copies what stands on the function itself, which would otherwise be nothing. */
export function noticeSpread(markRoute: object): void {
  Object.assign(markRoute, { [uncalled]: true });
}

/** The marks of all limiters. */
export function findMarks(route: RouteOptions): readonly RouteMark[] {
  if (uncalled in route)
    throw new LimitError(
      "`...protect.route` protects nothing without its limits. Write `...protect.route({ perUser: (request) => request.user.id })`",
    );
  return Object.getOwnPropertySymbols(route)
    .map((key): unknown => Reflect.get(route, key))
    .filter(isMark);
}

function isMark(value: unknown): value is RouteMark {
  return typeof value === "object" && value !== null && known.has(value);
}
