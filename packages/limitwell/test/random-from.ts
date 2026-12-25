import { createRandom } from "../src/stores/suite/random.ts";

export interface Random {
  /** From 0 to below 1. */
  next(): number;
  int(least: number, most: number): number;
  chance(share: number): boolean;
  pick<const T>(...from: readonly T[]): T;
}

/** The same choices for the same seed, so that a run that failed can be repeated. */
export function randomFrom(seed: number): Random {
  const below = createRandom(seed);
  const next = () => below(2 ** 32) / 2 ** 32;
  return {
    next,
    int: (least, most) => least + below(most - least + 1),
    chance: (share) => next() < share,
    pick: (...from) => from[below(from.length)] as (typeof from)[number],
  };
}
