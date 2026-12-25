import { hasPlaces } from "../limits/limit.js";
import type { StoreLimit } from "../stores/store.js";
import type { CountedBy } from "./counted-by.js";

/** What was charged at one limit. */
export interface ChargedPart {
  readonly name: string;
  /** Absent when each request counts 1. */
  readonly unit: string | undefined;
  /** The limit in the store. */
  readonly limit: StoreLimit;
  /** The limit in this process, when it counts alone. */
  readonly here: StoreLimit;
  /** What the store needs to correct this charge the next time. */
  mark: string;
  /** What it costs at the moment. */
  units: number;
}

/** What was charged for one claim, and where it is counted. */
export interface Charge {
  /** The number of the check that charged it. It names its places. */
  readonly number: number;
  readonly by: CountedBy;
  parts: readonly ChargedPart[];
  /** Counted by this process, while the store may know its places as well. */
  mayBeInStore: boolean;
  /** Counted by this process, and since the store is back its places there too. */
  isInStoreToo: boolean;
  /** Counted by the store, and its places by this process too, since the store went away. */
  isHereToo: boolean;
  /** Settled when no renewal of its places is under way any more. */
  renewal: Promise<unknown> | undefined;
  /** Counted by the store, whose answer came too late, so this process has counted the same by itself. Has no places. */
  readonly isLate: boolean;
  /** For work that this process let in by itself: what the store has charged for it too, in an answer that came late. */
  late: Charge | undefined;
  /** Hears of that, once the work has begun. */
  whenChargedLate: (() => void) | undefined;
}

/** What a part has cost in the end. For a failure that is its units, and 0 when nothing failed. */
export interface Correction {
  readonly part: ChargedPart;
  readonly cost: number;
}

/** Does this part last until the work has ended? */
export function holdsPlace({ limit }: { readonly limit: StoreLimit }): boolean {
  return hasPlaces(limit.kind);
}
