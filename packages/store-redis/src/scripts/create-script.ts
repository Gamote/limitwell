import { LimitKind } from "limitwell";
import type { StoreLimit } from "limitwell/store";
import { hasPlaces } from "./limits.js";
import { hasLine } from "./next-server.js";

/** What the limits of one call use. */
interface Uses {
  /** At least one that counts over time: a rate, or failures. */
  readonly overTime: boolean;
  readonly rates: boolean;
  readonly quotas: boolean;
  /** At least one whose work has a place: open work, or failures. */
  readonly places: boolean;
  /** At least one that counts exactly. */
  readonly charges: boolean;
  readonly blocks: boolean;
  /** It knows which server is next, at least at one of them. */
  readonly order: boolean;
  /** Requests can wait at one of them, and it doesn't know the order. So it answers nothing when somebody waits. */
  readonly line: boolean;
}

/** The text of a script for these limits. `isInOrder` says whether it needs the order in which servers wait. */
export type Script = (limits: readonly StoreLimit[], isInOrder?: boolean) => string;

/**
 * Puts a script together from only those pieces that its limits use. Redis defines every function of a script anew in
 * each call, and that would be a quarter of its time.
 */
export function createScript(choose: (uses: Uses) => readonly (string | false)[]): Script {
  const texts = new Map<string, string>();
  return (limits, isInOrder = false) => {
    const uses: Uses = {
      overTime: limits.some(({ kind }) => kind === LimitKind.RATE || kind === LimitKind.FAILURES),
      rates: limits.some(({ kind }) => kind === LimitKind.RATE),
      quotas: limits.some(({ kind }) => kind === LimitKind.QUOTA),
      places: limits.some(({ kind }) => hasPlaces(kind)),
      charges: limits.some(({ countsForMs }) => countsForMs > 0),
      blocks: limits.some(({ block }) => block !== undefined),
      order: isInOrder && limits.some(hasLine),
      line: !isInOrder && limits.some(hasLine),
    };
    const name = Object.values(uses).join();
    const known = texts.get(name);
    if (known !== undefined) return known;
    const text = choose(uses)
      .filter((piece) => piece !== false)
      .join("");
    texts.set(name, text);
    return text;
  };
}
