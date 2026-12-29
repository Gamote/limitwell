import { LimitError } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { type CallerExamples, type Callers, checkCallers } from "../callers/callers.js";

/** What a request costs, by the unit. */
export type Cost =
  Readonly<Record<string, unknown>> | ((request: object) => Readonly<Record<string, unknown>>);

/** What an app says about one route. */
export interface Mark {
  /** Of the limits that it belongs to. */
  readonly adapter: Adapter;
  readonly callers: Callers;
  readonly cost?: Cost | undefined;
  readonly runWhenCallerLeft?: boolean | undefined;
  /** The route is never limited. */
  readonly isSkipped?: boolean;
}

type GivenRouteOptions = Pick<Mark, "cost" | "runWhenCallerLeft">;

const OPTIONS = ["cost", "runWhenCallerLeft"] as const;

/** `calls` was called with this. It comes from an app that may be written without types. */
export function readMark(
  adapter: Adapter,
  who: Readonly<Record<string, unknown>>,
  options: unknown,
  calls: string,
  examples: CallerExamples,
): Mark {
  const callers = checkCallers(adapter, who, calls, examples);
  const given = checkRouteOptions(adapter, options, calls);
  // An option alone says something about the limits that hold for all routes.
  const isEmpty = given.cost === undefined && given.runWhenCallerLeft === undefined;
  if (isEmpty && Object.keys(callers).length === 0) throw makeEmptyError(adapter, calls, examples);
  return { adapter, callers, ...given };
}

/** What a function says a request costs, the core checks. */
function checkRouteOptions(adapter: Adapter, given: unknown, calls: string): GivenRouteOptions {
  const options = adapter.readOptions(given, OPTIONS, `${calls}()`) as GivenRouteOptions;
  const { cost } = options;
  if (cost === undefined || typeof cost === "function") return options;
  if (typeof cost !== "object" || cost === null)
    throw new LimitError(
      "`cost` names the units, such as { tokens: 5 }, or is a function that does",
    );
  adapter.checkCost(cost);
  return options;
}

/** For a call that would change nothing, while whoever wrote it may believe that the route is limited. */
export function makeEmptyError(
  adapter: Adapter,
  calls: string,
  { byAddress }: CallerExamples,
): LimitError {
  const [first] = adapter.kinds.keys();
  return new LimitError(
    `Name at least one limit, such as { ${first}: ${byAddress} }. That counts by address, so it also limits visitors who aren't signed in. When the limits for all routes are enough here, leave ${calls}() out`,
  );
}
