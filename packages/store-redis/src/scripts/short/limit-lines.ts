import type { StoreLimit } from "limitwell/store";

/**
 * What the short script does for one limit. All limits stand in one text, one after the other and without functions, so
 * each name in it ends with the number of its limit.
 */
export interface LimitLines {
  /**
   * Reads what is used. Where it finds something that only the large script has a rule for, it ends the script without an
   * answer. So nothing is written before all limits are read.
   */
  readonly read: string;
  /** Whether one more fits. */
  readonly hasRoom: string;
  /** What only a refusal has to work out. It can end the script as well. */
  readonly refuse: string;
  /**
   * Counts one more. A full Redis refuses a write that needs room, unless the script has written something before. So
   * whatever takes something away goes first, and right after it what needs room. Then all limits are counted or none.
   */
  readonly charge: string;
  /** What is kept of the charge for a call that arrives again, as the large script keeps it. */
  readonly kept: string;
  readonly refusal: readonly string[];
  readonly admission: readonly string[];
}

/** One kind of limit in the short script. */
export interface ShortKind {
  /**
   * No other kind has the same. In each text the limits stand in this order, so that there are few texts: Redis keeps all
   * of them.
   */
  readonly order: number;
  /** What the script has to know about a limit besides its keys. */
  readonly values: (limit: StoreLimit) => readonly number[];
  /** `keys` are those of `limitKeys`, and all three are words of the script. */
  readonly write: (n: number, keys: readonly string[], values: readonly string[]) => LimitLines;
}
