import { type Charge, type ChargedPart, type Correction, holdsPlace } from "../claims/charge.js";
import { CountedBy } from "../claims/counted-by.js";
import type { CallNumbers } from "../stores/call-numbers.js";
import type { StoreAccess } from "../stores/store-access.js";
import { createJob, type FinishJob, onlyPlaces, takeMarks, toStoreFinish } from "./finish-job.js";
import type { LastSeen } from "./last-seen.js";
import type { Unsent } from "./unsent.js";

export interface GivingBackParts {
  /** Where this process counts while the store is away. */
  readonly local: StoreAccess;
  readonly numbers: CallNumbers;
  readonly unsent: Unsent;
  /** Absent when no limit needs it. */
  readonly lastSeen: LastSeen | undefined;
  /** There may be room again at the limit and caller of this key. */
  readonly whenFreed: (key: string) => void;
}

/** Tells the store what has ended and what it cost. Never rejects: what can't be sent is kept for later. */
export class GivingBack {
  readonly #with: GivingBackParts;
  #underWay = 0;

  constructor(parts: GivingBackParts) {
    this.#with = parts;
  }

  /** How many ends and corrections the store hasn't answered yet. */
  get underWay(): number {
    return this.#underWay;
  }

  /** `before` is what was told of the same work already: a correction needs the mark that the one before was answered with. */
  async giveBack(
    charge: Charge,
    corrections: () => readonly Correction[],
    before?: Promise<void>,
  ): Promise<void> {
    this.#underWay++;
    try {
      // Not one turn later than it has to be, or whoever asks after this could overtake it on the way to the store.
      if (before !== undefined) await before;
      await this.#giveBack(charge, corrections());
    } finally {
      this.#underWay--;
    }
  }

  async #giveBack(charge: Charge, all: readonly Correction[]): Promise<void> {
    // A renewal that arrives after the end would put the place back.
    if (charge.renewal !== undefined) await charge.renewal;
    const corrections = all.filter(({ part, cost }) => holdsPlace(part) || cost !== part.units);
    if (corrections.length === 0) return;
    const freed = corrections.filter(({ part, cost }) => holdsPlace(part) || cost < part.units);
    const job = createJob(this.#with.numbers.next(), charge.number, corrections);
    if (charge.by === CountedBy.STORE && !charge.isLate)
      for (const correction of corrections) this.#with.lastSeen?.noteCost(correction);
    for (const { part, cost } of corrections) if (!holdsPlace(part)) part.units = cost;
    await this.#finish(charge, job);
    for (const { part } of freed) this.#with.whenFreed(part.limit.key);
  }

  /**
   * A check was answered, although nobody waited for it any more. What it has left in the store is given back at once:
   * the `unwanted` charges, and the places that have ended or whose end is kept already.
   */
  async giveBackLate(check: number, unwanted: readonly ChargedPart[] = []): Promise<void> {
    const { numbers, unsent, whenFreed } = this.#with;
    const ended = unsent.repeatEnds(check);
    const corrections = unwanted
      .filter((part) => !holdsPlace(part))
      .map((part) => ({ part, cost: 0 }));
    if (corrections.length > 0) unsent.add(createJob(numbers.next(), check, corrections));
    if (!(await unsent.sendFor(check))) return;
    for (const { limit } of [...unwanted, ...ended.map(({ part }) => part)]) whenFreed(limit.key);
  }

  async #finish(charge: Charge, job: FinishJob): Promise<void> {
    if (charge.by === CountedBy.STORE) {
      if (charge.isHereToo) await this.#finishHere(onlyPlaces(job));
      return this.#with.unsent.tell(job);
    }
    await this.#finishHere(job);
    // What the store has charged beside places is known only when its answer came late. That is corrected by itself.
    if (charge.mayBeInStore) await this.#with.unsent.tell(onlyPlaces(job));
  }

  async #finishHere(job: FinishJob): Promise<void> {
    if (job.parts.length === 0) return;
    const { local, numbers } = this.#with;
    const finish = toStoreFinish(numbers.process, job, CountedBy.PROCESS);
    takeMarks(job, await local.finish(finish));
  }
}
