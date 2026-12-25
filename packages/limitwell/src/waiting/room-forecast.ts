import type { StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import { type Entries, EntriesAtPace, ExactEntries, msAtPace, type Release } from "./entries.js";

/** A difference this small comes from rounding to whole milliseconds. */
const ROUNDING_MS = 2;

/**
 * When units come free at a rate, as the store told it last. So everybody in a line can be told its own time: more may be
 * free than the front needs, and where units count exactly not every cost fits beside every other.
 */
export class RoomForecast {
  /** Soonest first. Absent when nobody knows, because something was given back. */
  #releases: readonly Release[] | undefined;
  #left = 0;
  #heardAt: number | undefined;
  /**
   * After a pause, and while something is paid back, one passes after the other, which the releases don't show. Then units
   * pass at the pace from this moment on.
   */
  #evenlyFrom: number | undefined;
  /** At a pace: when nothing is used any more. Absent when nobody knows, because something was given back. */
  #fullAgainAt: number | undefined;
  /** How often something was heard or forgotten. What was worked out before holds no longer then. */
  changes = 0;

  get isKnown(): boolean {
    return this.#releases !== undefined || this.#fullAgainAt !== undefined;
  }

  /** `isFront` says whether it was an answer for the one in front, whose turn everybody else's follows. */
  hear(answer: StoreLimitAnswer, limit: StoreLimit, isFront: boolean, now: number): void {
    const { frees, charged, fullAgainMs, waitMs, left } = answer;
    this.changes++;
    if (limit.countsForMs === 0) {
      this.#fullAgainAt = now + fullAgainMs;
      return;
    }
    const took = msAtPace(limit.units, limit);
    if (frees !== undefined) this.#releases = frees.map(([ms, units]) => ({ at: now + ms, units }));
    else if (charged) {
      const at = now + Math.min(limit.countsForMs + limit.groupMs, fullAgainMs);
      if (this.#releases !== undefined)
        this.#releases = [...this.#releases, { at, units: limit.units }];
      if (this.#evenlyFrom !== undefined) this.#evenlyFrom += took;
    }
    this.#releases = this.#releases?.filter(({ at }) => at > now);
    // More is left than the releases say, so something was given back.
    if (this.#releases !== undefined && left > this.#unreleased(limit)) this.forget();
    this.#left = left;
    this.#heardAt = now;
    if (typeof waitMs !== "number" || waitMs <= 0) return;
    // After a pause the first one passes at its end, whatever it costs, so only its own answer tells from when on.
    if (!isFront && this.#evenlyFrom !== undefined) return;
    this.#evenlyFrom = undefined;
    const at = now + waitMs;
    const byReleases = this.entries(limit, now).timeFor(limit.units);
    if (at > byReleases + ROUNDING_MS) this.#evenlyFrom = at - took;
  }

  /** Something changed, so the times no longer hold. */
  forget(): void {
    this.changes++;
    this.#releases = undefined;
    this.#evenlyFrom = undefined;
    this.#fullAgainAt = undefined;
    this.#left = 0;
  }

  /** For the times of those who get in one after the other from now on. */
  entries(limit: StoreLimit, now: number): Entries {
    if (limit.countsForMs === 0) {
      const fullAgainMs = Math.max(0, (this.#fullAgainAt ?? now) - now);
      return new EntriesAtPace(limit, { now, fullAgainMs });
    }
    return new ExactEntries(limit, {
      releases: this.#releases ?? [],
      left: this.#unreleased(limit),
      now: this.#heardAt ?? now,
      evenlyFrom: this.#evenlyFrom,
    });
  }

  /** What is left by what was heard, where units count exactly. */
  #unreleased({ size }: StoreLimit): number {
    if (this.#releases === undefined) return this.#left;
    return this.#releases.reduce((left, { units }) => left - units, size);
  }
}
