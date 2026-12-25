import type { StoreLimit } from "../stores/store.js";
import { msFor, unitsIn } from "./level.js";

/** Until when a charge of this moment counts, at a limit that counts exactly. */
export function countsUntil(now: number, { countsForMs, groupMs }: StoreLimit): number {
  return Math.ceil((now + countsForMs) / groupMs) * groupMs;
}

/**
 * What was charged during the last period, in groups of charges that stop counting together.
 *
 * Most callers have a few, and there are many callers. So the lists grow by a quarter, where V8 makes room for 17 at once,
 * and the units are only kept once a group has more than one, or a part of one.
 */
export class ChargeList {
  /** Until when each group counts, soonest first. Those before `#first` are over, and from `#behind` on there is room. */
  #ends: number[] = [];
  /** The units of the group at the same place in `#ends`. Never 0. Absent while each has one. */
  #units: number[] | undefined;
  #first = 0;
  #behind = 0;
  #total = 0;

  get total(): number {
    return this.#total;
  }

  /** When the last of them stops counting. */
  get end(): number | undefined {
    return this.#behind === this.#first ? undefined : this.#endAt(this.#behind - 1);
  }

  add(units: number, end: number): void {
    let at = this.#behind;
    while (at > this.#first && this.#endAt(at - 1) >= end) at--;
    if (at < this.#behind && this.#endAt(at) === end)
      this.#write(at, end, this.#unitsAt(at) + units);
    else this.#insert(at, end, units);
    this.#total += units;
  }

  /** Takes units off the group that counts until `end`, and at most what it holds. */
  remove(units: number, end: number): void {
    const at = this.#ends.indexOf(end, this.#first);
    if (at === -1 || at >= this.#behind) return;
    const held = this.#unitsAt(at);
    if (units < held) {
      this.#write(at, end, held - units);
      this.#total -= units;
    } else this.#cut(at, at + 1);
  }

  /** Forgets what no longer counts. */
  moveTo(now: number, limit: StoreLimit): void {
    let over = this.#first;
    while (over < this.#behind && this.#endAt(over) <= now) over++;
    if (over > this.#first) this.#cut(this.#first, over);
    this.#turnBack(countsUntil(now, limit));
  }

  /** The clock went back: still nothing counts for longer than a period from now. */
  #turnBack(latest: number): void {
    let tooLate = this.#behind;
    while (tooLate > this.#first && this.#endAt(tooLate - 1) > latest) tooLate--;
    if (tooLate < this.#behind) this.add(this.#cut(tooLate, this.#behind), latest);
  }

  /** How long until so many of the units have stopped counting. */
  waitForUnitsMs(units: number, now: number): number {
    let missing = units;
    if (missing <= 0) return 0;
    for (let at = this.#first; at < this.#behind; at++) {
      missing -= this.#unitsAt(at);
      if (missing <= 0) return this.#endAt(at) - now;
    }
    return (this.end ?? now) - now;
  }

  /** What would still be used if everything had drained at the pace since it was charged. */
  usedAtPace(now: number, countsForMs: number, microsecondsPerUnit: number): number {
    let drainedAt = now;
    let units = 0;
    // From the newest to the oldest: whatever came since a charge drains after it.
    for (let at = this.#behind - 1; at >= this.#first; at--) {
      units += this.#unitsAt(at);
      const chargedAt = Math.min(now, this.#endAt(at) - countsForMs);
      drainedAt = Math.max(drainedAt, chargedAt + msFor(units, microsecondsPerUnit));
    }
    return unitsIn(drainedAt - now, microsecondsPerUnit);
  }

  /** In how many milliseconds how many units have stopped counting, soonest first. */
  frees(now: number): (readonly [ms: number, units: number])[] {
    const frees: (readonly [ms: number, units: number])[] = [];
    for (let at = this.#first; at < this.#behind; at++)
      frees.push([this.#endAt(at) - now, this.#unitsAt(at)]);
    return frees;
  }

  #endAt(at: number): number {
    return this.#ends[at] ?? 0;
  }

  #unitsAt(at: number): number {
    return this.#units?.[at] ?? 1;
  }

  #write(at: number, end: number, units: number): void {
    this.#ends[at] = end;
    if (units !== 1) this.#units ??= new Array<number>(this.#ends.length).fill(1);
    if (this.#units !== undefined) this.#units[at] = units;
  }

  /** Those from this place on move by one. */
  #insert(place: number, end: number, units: number): void {
    const later = this.#behind - place;
    if (this.#behind === this.#ends.length) this.#makeRoom();
    const at = this.#behind - later;
    for (let i = this.#behind; i > at; i--)
      this.#write(i, this.#endAt(i - 1), this.#unitsAt(i - 1));
    this.#write(at, end, units);
    this.#behind++;
  }

  /**
   * Moves the groups to the front when enough is free there, or else into lists that fit. Those can be shorter too, so that
   * after a rush nobody takes much memory for as long as they come.
   */
  #makeRoom(): void {
    const first = this.#first;
    const held = this.#behind - first;
    const length = held + Math.ceil(held / 4) + 1;
    const staysInPlace = first > held / 4 && this.#ends.length <= 2 * length;
    const move = (list: number[], filler: number) => {
      const moved = staysInPlace ? list : new Array<number>(length).fill(filler);
      for (let i = 0; i < held; i++) moved[i] = list[first + i] ?? filler;
      return moved;
    };
    // A fraction, since V8 has to convert a list of small whole numbers when the first time is written into it.
    this.#ends = move(this.#ends, 0.5);
    if (this.#units !== undefined) this.#units = move(this.#units, 1);
    this.#first = 0;
    this.#behind = held;
  }

  /** Takes out the groups from one place to before another, and answers how many units they held. */
  #cut(from: number, to: number): number {
    let units = 0;
    for (let at = from; at < to; at++) units += this.#unitsAt(at);
    this.#total -= units;
    if (from === this.#first) this.#first = to;
    else {
      for (let i = to; i < this.#behind; i++)
        this.#write(i - to + from, this.#endAt(i), this.#unitsAt(i));
      this.#behind -= to - from;
    }
    return units;
  }
}
