import { LimitError } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { type Callers, checkCallers } from "../callers/callers.js";

/** What a request costs, by the unit. */
export type Cost =
  Readonly<Record<string, unknown>> | ((request: object) => Readonly<Record<string, unknown>>);

/** What `protect.route` and `protect.none` say about a route. */
export interface Mark {
  /** Of the limits that it belongs to. */
  readonly adapter: Adapter;
  readonly callers: Callers;
  readonly cost?: Cost | undefined;
  readonly runWhenCallerLeft?: boolean | undefined;
  /** The route is never limited. */
  readonly isNone?: boolean;
}

type GivenRouteOptions = Pick<Mark, "cost" | "runWhenCallerLeft">;

const OPTIONS = ["cost", "runWhenCallerLeft"] as const;

/** What `protect.route` was called with. It comes from an app that may be written without types. */
export function readMark(
  adapter: Adapter,
  who: Readonly<Record<string, unknown>>,
  options: unknown,
): Mark {
  const callers = checkCallers(adapter, who);
  const given = checkRouteOptions(adapter, options);
  refuseEmptyMark(adapter, callers, given);
  return { adapter, callers, ...given };
}

/** What a function says a request costs, the core checks. */
function checkRouteOptions(adapter: Adapter, given: unknown): GivenRouteOptions {
  const options = adapter.readOptions(given, OPTIONS, "protect.route()") as GivenRouteOptions;
  const { cost } = options;
  if (cost === undefined || typeof cost === "function") return options;
  if (typeof cost !== "object" || cost === null)
    throw new LimitError(
      "`cost` names the units, such as { tokens: 5 }, or is a function that does",
    );
  adapter.checkCost(cost);
  return options;
}

/** For a mark that would change nothing, while whoever wrote it may believe that the route is limited. */
function refuseEmptyMark(adapter: Adapter, callers: Callers, given: GivenRouteOptions): void {
  if (Object.keys(callers).length > 0) return;
  if (given.cost !== undefined || given.runWhenCallerLeft !== undefined) return;
  const [first] = adapter.kinds.keys();
  throw new LimitError(
    `Name at least one limit, such as { ${first}: ip }. ip counts by address, so it also limits visitors who aren't signed in. When the limits for all routes are enough here, leave protect.route() out`,
  );
}
