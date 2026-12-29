import { isSameCaller } from "../callers/same-caller.js";
import { NO_ADDRESS } from "../callers/watch-address.js";
import { readAtOnce } from "../routes/read-at-once.js";
import type { RouteLimit } from "../routes/route-limits.js";

/** Whom the functions of an app have named, by the name of the limit. */
export interface NamedCallers {
  /** Holds every limit that was asked, with nobody where the function failed. */
  readonly who: Readonly<Record<string, unknown>>;
  /** Why one of them named nobody. Absent when none failed. */
  readonly faults?: Readonly<Record<string, unknown>> | undefined;
}

/** What is known of the address of a request that may have lost it, since its caller left or its body was sent on. */
export interface Origin {
  /** Absent when it wasn't read then. */
  readonly arrivedFrom: string | undefined;
  /** Has something taken the connection off the request? */
  isDetached(): boolean;
}

/** Nobody is named again who is in `known`. Whoever counts by address keeps the one of the arrival. */
export function nameCallers(
  asked: readonly RouteLimit[],
  request: object,
  known?: NamedCallers["who"],
  origin?: Origin,
): NamedCallers {
  const who: Record<string, unknown> = {};
  let faults: Record<string, unknown> | undefined;
  for (const { name, nameCaller } of asked)
    try {
      const isKnown = known !== undefined && Object.hasOwn(known, name);
      const caller = isKnown ? known[name] : readAtOnce(nameCaller(request));
      who[name] = isSameCaller(caller, NO_ADDRESS) ? putBack(caller, origin?.arrivedFrom) : caller;
    } catch (error) {
      // Some frameworks throw when they look for the address of such a request.
      if (origin?.isDetached()) {
        who[name] = putBack(undefined, origin.arrivedFrom);
        continue;
      }
      who[name] = undefined;
      faults = { ...faults, [name]: error };
    }
  return { who, faults };
}

/** The caller may have a plan beside the address. */
function putBack(caller: unknown, address = NO_ADDRESS): unknown {
  return typeof caller === "object" ? { ...caller, id: address } : address;
}
