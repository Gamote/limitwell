import { readAtOnce } from "../routes/read-at-once.js";
import type { RouteLimit } from "../routes/route-limits.js";

/** Whom the functions of an app have named, by the name of the limit. */
export interface NamedCallers {
  /** Holds every limit that was asked, with nobody where the function failed. */
  readonly who: Readonly<Record<string, unknown>>;
  /** Why one of them named nobody. Absent when none failed. */
  readonly faults?: Readonly<Record<string, unknown>> | undefined;
}

/** Nobody is named again who is in `known`: a request has no address any more when its body was sent on to another server. */
export function nameCallers(
  asked: readonly RouteLimit[],
  request: object,
  known?: NamedCallers["who"],
): NamedCallers {
  const who: Record<string, unknown> = {};
  let faults: Record<string, unknown> | undefined;
  for (const { name, nameCaller } of asked)
    try {
      const isKnown = known !== undefined && Object.hasOwn(known, name);
      who[name] = isKnown ? known[name] : readAtOnce(nameCaller(request));
    } catch (error) {
      who[name] = undefined;
      faults = { ...faults, [name]: error };
    }
  return { who, faults };
}
