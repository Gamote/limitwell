/** A request, as far as rounds go. */
export interface InRound {
  readonly claim: { readonly arrivedAt: number };
  /** Its round in the line where it stands, if callers take turns there. */
  round: number;
}

/** Why somebody leaves a line. */
export const Leaving = {
  GOT_IN: "GOT_IN",
  GAVE_UP: "GAVE_UP",
  /** It waits at another limit now, and may come back. */
  MOVED: "MOVED",
} as const;
export type Leaving = (typeof Leaving)[keyof typeof Leaving];

/** The requests of one caller that wait, in the order in which they came. */
interface CallerRounds<One> {
  readonly waiters: One[];
  /** Soonest first. The first of the requests has the first of them, and so on. */
  readonly rounds: number[];
}

/**
 * Where callers take turns, a line goes on in rounds, with one request of each caller. Whoever comes new gets into the
 * next round, because one that took in new ones would never end while they keep coming.
 */
export class Rounds<One extends InRound> {
  readonly #callers = new Map<string, CallerRounds<One>>();
  /** Those with requests that have another round than they know. */
  readonly #changed = new Set<CallerRounds<One>>();
  /** Nobody who waits is in an earlier round. */
  #reached = 0;

  /** Of so many callers it knows something. */
  get size(): number {
    return this.#callers.size;
  }

  /** The round of a request that isn't here yet. */
  roundFor(caller: string, { claim }: InRound): number {
    const own = this.#callers.get(caller);
    if (own === undefined) return this.#reached + 1;
    return own.rounds[placeFor(claim.arrivedAt, own.waiters)] ?? this.#nextRound(own.rounds);
  }

  /** Those of this caller which came later make room. */
  join(caller: string, waiter: One): void {
    const own = this.#callers.get(caller);
    if (own === undefined) {
      waiter.round = this.#reached + 1;
      this.#callers.set(caller, { waiters: [waiter], rounds: [waiter.round] });
      return;
    }
    const { waiters, rounds } = own;
    const last = this.#nextRound(rounds);
    rounds.push(last);
    const place = placeFor(waiter.claim.arrivedAt, waiters);
    waiter.round = rounds[place] ?? last;
    if (place === waiters.length) waiters.push(waiter);
    else {
      waiters.splice(place, 0, waiter);
      this.#changed.add(own);
    }
  }

  /** Answers which request is the first of its caller now, if it got its round from the one that leaves. */
  leave(caller: string, waiter: One, leaving: Leaving): One | undefined {
    const own = this.#callers.get(caller);
    if (own === undefined) return undefined;
    const { waiters, rounds } = own;
    const place = waiters.indexOf(waiter);
    takeOut(waiters, place);
    // Whoever gives up has had no turn, so its round goes to the next one of its caller, and so on to the last one.
    if (leaving === Leaving.GAVE_UP) rounds.pop();
    else takeOut(rounds, place);
    const [first] = waiters;
    if (first === undefined) {
      this.#callers.delete(caller);
      this.#changed.delete(own);
      return undefined;
    }
    if (leaving !== Leaving.GAVE_UP || place === waiters.length) return undefined;
    this.#changed.add(own);
    if (place > 0) return undefined;
    first.round = rounds[0] ?? first.round;
    return first;
  }

  /** Tells the requests their rounds, and answers whether any of them has another one now. */
  settle(): boolean {
    if (this.#changed.size === 0) return false;
    for (const { waiters, rounds } of this.#changed)
      for (const [at, waiter] of waiters.entries()) waiter.round = rounds[at] ?? waiter.round;
    this.#changed.clear();
    return true;
  }

  /** This one has got in. If it asked together with the one in front and passed it, the round of that one is still to come. */
  reach({ round }: InRound, front: InRound | undefined): void {
    this.#reached = Math.min(round, front?.round ?? round);
  }

  #nextRound(rounds: readonly number[]): number {
    return (rounds.at(-1) ?? this.#reached) + 1;
  }
}

/** Most leave from the front, which moves nobody else. */
export function takeOut(all: unknown[], place: number): void {
  if (place === 0) all.shift();
  else all.splice(place, 1);
}

/** Most come last. */
function placeFor(arrivedAt: number, waiters: readonly InRound[]): number {
  return waiters.findLastIndex(({ claim }) => claim.arrivedAt <= arrivedAt) + 1;
}
