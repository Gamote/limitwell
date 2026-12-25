import type { StoreLimit } from "../stores/store.js";

/** Keeps a caller out who was over a limit. */
export interface Block {
  readonly until: number;
  /** How many there were in a row, with this one. */
  readonly times: number;
  /** The next one after that is a first one again. */
  readonly forgetAt: number;
}

/** Each lasts twice as long as the one before, and at least until nothing is used any more, which is in `usedForMs`. */
export function beginBlock(
  before: Block | undefined,
  { firstMs, mostMs }: NonNullable<StoreLimit["block"]>,
  now: number,
  usedForMs: number,
): Block {
  const times = before?.times ?? 0;
  const until = now + Math.max(Math.min(mostMs, firstMs * 2 ** times), usedForMs);
  return { until, times: times + 1, forgetAt: until + mostMs };
}

/** A block that another store has told of. How many came before it isn't told, so it counts as a first one. */
export function blockSeen({ mostMs }: NonNullable<StoreLimit["block"]>, until: number): Block {
  return { until, times: 1, forgetAt: until + mostMs };
}

/** The block as it is now, seen last `at` another moment. When the clock went back, its end goes with it. */
export function blockNow(block: Block, at: number, now: number): Block | undefined {
  if (block.forgetAt <= now) return undefined;
  if (now >= at) return block;
  const back = at - now;
  return { ...block, until: block.until - back, forgetAt: block.forgetAt - back };
}
