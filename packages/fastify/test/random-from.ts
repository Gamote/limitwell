export interface Random {
  chance(share: number): boolean;
  pick<const T>(from: readonly T[]): T;
}

/** The same choices for the same seed, so that a run that failed can be repeated. */
export function randomFrom(seed: number): Random {
  let state = seed;
  // Mulberry32: https://github.com/cprosche/mulberry32
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (share) => next() < share,
    pick: (from) => from[Math.floor(next() * from.length)] as (typeof from)[number],
  };
}
