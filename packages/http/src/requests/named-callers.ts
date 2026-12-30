import { isSameCaller, readId } from "../callers/same-caller.js";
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
  /** Whom the functions of the app named on arrival. Absent where none was asked then. */
  readonly arrivedAs: NamedCallers["who"] | undefined;
  /** For a function that could name nobody then. Absent when it wasn't read. */
  readonly arrivedFrom: string | undefined;
  /** Has something taken the connection off the request? */
  isDetached(): boolean;
}

/** Nobody is named again who is in `known`. Whoever has lost the address keeps the name of the arrival. */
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
      who[name] = isSameCaller(caller, NO_ADDRESS) ? putBack(caller, name, origin) : caller;
    } catch (error) {
      // Some frameworks throw when they look for the address of such a request.
      if (origin?.isDetached()) {
        who[name] = putBack(undefined, name, origin);
        continue;
      }
      who[name] = undefined;
      faults = { ...faults, [name]: error };
    }
  return { who, faults };
}

/** Either may have a plan beside the address, and the later one is right. */
function putBack(caller: unknown, name: string, origin: Origin | undefined): unknown {
  const arrivedAs = origin?.arrivedAs?.[name];
  const id = readId(arrivedAs) ?? origin?.arrivedFrom ?? NO_ADDRESS;
  const named = caller ?? arrivedAs;
  return typeof named === "object" ? { ...named, id } : id;
}
