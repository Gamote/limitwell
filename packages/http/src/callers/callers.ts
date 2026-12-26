import { LimitError } from "limitwell";
import type { Adapter } from "limitwell/adapter";

/** Names the caller at one limit. What it answers is checked by the core. */
export type NameCaller = (request: object) => unknown;

/** By the name of the limit. */
export type Callers = Readonly<Record<string, NameCaller>>;

/** What the types say, for an app without them. */
export function checkCallers(
  { kinds }: Adapter,
  callers: Readonly<Record<string, unknown>>,
): Callers {
  if (typeof callers !== "object" || callers === null)
    throw new LimitError(
      "protect.route() takes the limits of the route, each with a function that names the caller: protect.route({ perUser: ip })",
    );
  for (const [limit, nameCaller] of Object.entries(callers)) {
    if (!kinds.has(limit))
      throw new LimitError(
        `There is no limit called "${limit}". The limits are ${[...kinds.keys()].join(", ")}`,
      );
    if (typeof nameCaller !== "function")
      throw new LimitError(
        `"${limit}" needs a function that names the caller, such as ip, or (request) => request.user.id`,
      );
  }
  return callers as Callers;
}
