import { LimitError } from "limitwell";
import type { Adapter } from "limitwell/adapter";

/** Names the caller at one limit. What it answers is checked by the core. */
export type NameCaller = (request: object) => unknown;

/** By the name of the limit. */
export type Callers = Readonly<Record<string, NameCaller>>;

/** What an app of this framework writes to name a caller, for errors. */
export interface CallerExamples {
  /** By address. */
  readonly byAddress: string;
  /** Somebody who is signed in. */
  readonly byUser: string;
}

/** What the types say, for an app without them. `calls` is the function that takes the limits of a route. */
export function checkCallers(
  { kinds }: Adapter,
  callers: Readonly<Record<string, unknown>>,
  calls: string,
  { byAddress, byUser }: CallerExamples,
): Callers {
  if (typeof callers !== "object" || callers === null)
    throw new LimitError(
      `${calls}() takes the limits of the route, each with a function that names the caller: ${calls}({ perUser: ${byUser} })`,
    );
  for (const [limit, nameCaller] of Object.entries(callers)) {
    if (!kinds.has(limit))
      throw new LimitError(
        `There is no limit called "${limit}". The limits are ${[...kinds.keys()].join(", ")}`,
      );
    if (typeof nameCaller !== "function")
      throw new LimitError(
        `"${limit}" needs a function that names the caller, such as ${byAddress}, or ${byUser}`,
      );
  }
  return callers as Callers;
}
