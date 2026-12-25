import type { StoreLimit } from "../store.js";
import { type Charge, charge, countExactly, sum, type UseBounds } from "./expected-use.js";
import { millisecondsPerUnit } from "./limits.js";
import { answeredWithin, CLOCK_MARGIN_MS, type Span } from "./time.js";

/** Works out what is in use at one limit whose requests come one after the other, with costs that are corrected. */
export interface ExpectedCount<Work> {
  charge(units: number, call: Span): Work;
  /** `change` is what the cost went up, or down when it is below 0. */
  correct(work: Work, change: number, call: Span): void;
  use(seen: Span): UseBounds;
}

interface ExactWork {
  /**
   * What this work may have charged, the newest last. There are several of these when a correction came so close to
   * the end of its charge that only the store knows which was first.
   */
  possible: readonly (readonly Charge[])[];
}

/** A correction keeps the time of its request. When that is over, less changes nothing, and more counts from now. */
export class ExpectedExactCount implements ExpectedCount<ExactWork> {
  readonly #works: ExactWork[] = [];
  readonly #limit: StoreLimit;

  constructor(limit: StoreLimit) {
    this.#limit = limit;
  }

  charge(units: number, call: Span): ExactWork {
    const work = { possible: [[charge(units, call)]] };
    this.#works.push(work);
    return work;
  }

  correct(work: ExactWork, change: number, call: Span): void {
    work.possible = work.possible.flatMap((charges) => this.#correct(charges, change, call));
  }

  use(seen: Span): UseBounds {
    const bounds = this.#works.map(({ possible }) => {
      const all = possible.map((charges) => countExactly(this.#limit, charges, seen));
      return {
        least: Math.min(...all.map(({ least }) => least)),
        most: Math.max(...all.map(({ most }) => most)),
      };
    });
    return {
      least: sum(bounds.map(({ least }) => least)),
      most: sum(bounds.map(({ most }) => most)),
    };
  }

  #correct(charges: readonly Charge[], change: number, call: Span): (readonly Charge[])[] {
    const newest = charges.at(-1);
    if (newest === undefined) return [charges];
    const { countsForMs, groupMs } = this.#limit;
    const isOver = call.sentAt > newest.answeredAt + countsForMs + groupMs + CLOCK_MARGIN_MS;
    const counts = answeredWithin(countsForMs, newest, call);
    const changed = { ...newest, units: Math.max(0, newest.units + change) };
    return [
      ...(isOver ? [] : [[...charges.slice(0, -1), changed]]),
      ...(counts ? [] : [change > 0 ? [...charges, charge(change, call)] : charges]),
    ];
  }
}

interface PaceWork {
  /** When the units of this work have drained, at the earliest and at the latest. */
  earliest: number;
  latest: number;
  /** The most of its units that can still be there. */
  most: number;
}

/** What drains evenly. Less is given back, but at most what of its own hasn't drained. */
export class ExpectedCountAtPace implements ExpectedCount<PaceWork> {
  readonly #pace: number;
  /** Each bound of the level, with the moment for which it was worked out. */
  #least = { level: 0, at: Number.NEGATIVE_INFINITY };
  #most = { level: 0, at: Number.NEGATIVE_INFINITY };

  constructor(limit: StoreLimit) {
    this.#pace = millisecondsPerUnit(limit);
  }

  charge(units: number, call: Span): PaceWork {
    this.#move(units, units, call);
    return { ...this.#drained(call), most: units };
  }

  correct(work: PaceWork, change: number, call: Span): void {
    const least = Math.max(0, (work.earliest - call.answeredAt - CLOCK_MARGIN_MS) / this.#pace);
    const most = Math.max(0, (work.latest - call.sentAt + CLOCK_MARGIN_MS) / this.#pace);
    const mostOfOwn = Math.min(work.most, most);
    if (change < 0) {
      this.#move(-Math.min(-change, mostOfOwn), -Math.min(-change, least), call);
      work.earliest += change * this.#pace;
      work.latest += change * this.#pace;
      work.most = Math.max(0, work.most + change);
      return;
    }
    this.#move(change, change, call);
    const { earliest, latest } = this.#drained(call);
    // No more of it is left than is used in all, and that can be less, since others gave something back.
    work.earliest = Math.min(earliest, call.sentAt + (least + change) * this.#pace);
    work.latest = latest;
    work.most = mostOfOwn + change;
  }

  use(seen: Span): UseBounds {
    const margin = CLOCK_MARGIN_MS / this.#pace;
    return {
      least: Math.max(0, this.#levelAt(this.#least, seen.answeredAt) - margin),
      most: Math.max(0, this.#levelAt(this.#most, seen.sentAt) + margin),
    };
  }

  #levelAt({ level, at }: { level: number; at: number }, now: number): number {
    return level - Math.max(0, now - at) / this.#pace;
  }

  /** The level is the lower, the earlier a call was decided. */
  #move(least: number, most: number, { sentAt, answeredAt }: Span): void {
    const low = Math.max(0, this.#levelAt(this.#least, sentAt)) + least;
    const high = Math.max(0, this.#levelAt(this.#most, answeredAt)) + most;
    this.#least = { level: Math.max(0, low), at: sentAt };
    this.#most = { level: Math.max(0, high), at: answeredAt };
  }

  #drained({ sentAt, answeredAt }: Span): { earliest: number; latest: number } {
    return {
      earliest: sentAt + this.#least.level * this.#pace,
      latest: answeredAt + this.#most.level * this.#pace,
    };
  }
}
