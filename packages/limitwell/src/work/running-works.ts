import type { Charge } from "../claims/charge.js";
import { CountedBy } from "../claims/counted-by.js";
import { type InList, LinkedList } from "../stores/linked-list.js";

/** Work that runs. */
export interface RunningWork extends InList<RunningWork> {
  readonly charge: Charge;
  readonly isOver: boolean;
  /** The limits at which it holds a place. Work at which only rates count holds none. */
  readonly holds: readonly string[];
  /** It ran for too long: tells it to stop, and gives back what it holds. */
  forget(longestWorkMs: number): void;
  /** When it began, or when something moved last. */
  aliveAt(now: number, longestWorkMs: number): number;
  /** The process ends: tells it to stop. What it holds is counted in full. */
  abandon(): Promise<void>;
}

/** All work of this process that runs, in the order in which it began. */
export class RunningWorks extends LinkedList<RunningWork> {
  /** Has work come that only the store counts? Every request asks for it while the store is away. */
  #hasNewInStore = false;

  override add(work: RunningWork): void {
    super.add(work);
    if (work.charge.by === CountedBy.STORE) this.#hasNewInStore = true;
  }

  /** Those with a place that only the store has counted. From now on this process counts them too. */
  takeOver(): readonly RunningWork[] {
    if (!this.#hasNewInStore) return [];
    this.#hasNewInStore = false;
    const works = this.all().filter(
      ({ charge, holds }) => charge.by === CountedBy.STORE && !charge.isHereToo && holds.length > 0,
    );
    for (const { charge } of works) charge.isHereToo = true;
    return works;
  }

  /** How much of it holds a place at each limit. With places there for two callers, a piece of work still counts once. */
  countPlaces(): ReadonlyMap<string, number> {
    const places = new Map<string, number>();
    for (const { holds } of this.all())
      for (const limit of new Set(holds)) places.set(limit, (places.get(limit) ?? 0) + 1);
    return places;
  }
}
