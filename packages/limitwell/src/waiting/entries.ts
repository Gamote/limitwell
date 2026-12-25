import type { StoreLimit } from "../stores/store.js";

/** So many units come free at this moment. */
export interface Release {
  readonly at: number;
  readonly units: number;
}

/** Several who get in one after the other, if nothing is given back. */
export interface Entries {
  /** When somebody with so many units gets in after them. `frontAt` is when the front of the line may ask. */
  timeFor(units: number, frontAt?: number): number;
  /** One more, before everybody who is asked about from now on. */
  add(units: number): void;
}

export interface PaceState {
  readonly now: number;
  /** In how many milliseconds nothing is used any more. */
  readonly fullAgainMs: number;
}

/** At a pace it only matters what all of them need together, and what the first of them needs. */
export class EntriesAtPace implements Entries {
  readonly #limit: StoreLimit;
  readonly #state: PaceState;
  #first: number | undefined;
  #units = 0;

  constructor(limit: StoreLimit, state: PaceState) {
    this.#limit = limit;
    this.#state = state;
  }

  timeFor(units: number, frontAt = Number.POSITIVE_INFINITY): number {
    const { now, fullAgainMs } = this.#state;
    const all = this.#units + units;
    const wait = fullAgainMs + msAtPace(all - this.#limit.size, this.#limit);
    const byState = now + Math.max(0, Math.ceil(wait));
    // More may be free than the front needs, and after a pause the front passes whatever it costs.
    return Math.min(frontAt + msAtPace(all - (this.#first ?? units), this.#limit), byState);
  }

  add(units: number): void {
    this.#first ??= units;
    this.#units += units;
  }
}

export interface ExactState {
  /** Soonest first. */
  readonly releases: readonly Release[];
  readonly left: number;
  readonly now: number;
  /** From when on units pass at the pace, one after the other. Absent when they don't have to. */
  readonly evenlyFrom: number | undefined;
}

/** Where units count exactly, each one waits until enough of them have come free. */
export class ExactEntries implements Entries {
  readonly #limit: StoreLimit;
  readonly #releases: readonly Release[];
  /** What gets in counts for a period from then on. */
  readonly #later: Release[] = [];
  /** How many of the releases have been used up. */
  #next = 0;
  #left: number;
  #at: number;
  #evenlyFrom: number | undefined;

  constructor(limit: StoreLimit, { releases, left, now, evenlyFrom }: ExactState) {
    this.#limit = limit;
    this.#releases = releases;
    this.#left = left;
    this.#at = now;
    this.#evenlyFrom = evenlyFrom;
  }

  timeFor(units: number, frontAt = 0): number {
    return Math.max(frontAt, this.#find(units).at);
  }

  add(units: number): void {
    const { at, left, next } = this.#find(units);
    this.#at = at;
    this.#left = left - units;
    this.#next = next;
    if (this.#evenlyFrom !== undefined) this.#evenlyFrom += msAtPace(units, this.#limit);
    this.#later.push({ at: at + this.#limit.countsForMs, units });
  }

  #find(units: number): { readonly at: number; readonly left: number; readonly next: number } {
    let at = this.#at;
    let left = this.#left;
    let next = this.#next;
    for (let release = this.#releaseAt(next); left < units && release !== undefined; ) {
      left += release.units;
      // What was charged last may count a moment longer than what gets in right after it.
      at = Math.max(at, release.at);
      release = this.#releaseAt(++next);
    }
    if (this.#evenlyFrom !== undefined)
      at = Math.max(at, this.#evenlyFrom + msAtPace(units, this.#limit));
    return { at, left, next };
  }

  #releaseAt(index: number): Release | undefined {
    const { length } = this.#releases;
    return index < length ? this.#releases[index] : this.#later[index - length];
  }
}

/** How long so many units take to drain. */
export function msAtPace(units: number, { microsecondsPerUnit }: StoreLimit): number {
  return (units * microsecondsPerUnit) / 1000;
}
