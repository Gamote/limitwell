import { chargedUnits } from "../../counting/charges.js";
import { type Count, emptyCount, keptForMs, openUnits, readLevel } from "../../counting/count.js";
import type { Counts } from "../../counting/decide.js";
import { drainMs, msFor } from "../../counting/level.js";
import { plainObject } from "../../platform/plain-object.js";
import type { InList } from "../linked-list.js";
import { BySecond } from "./by-second.js";

/** The count of one caller, with all that `LimitCounts` has to know about it: one object, since there can be very many. */
export interface Kept extends Count, InList<Kept> {
  /** What it is found by, in one of the two maps. */
  readonly name: string;
  /** Where it stands in line to be forgotten. Absent while it has open places. */
  line: BySecond<Kept> | undefined;
  second: number;
  /** Has it been asked about since it went to its place? */
  isStale: boolean;
}

/** What stands before and behind the caller in a key, at a limit where that is the same for all. */
export interface KeyFrame {
  readonly before: string;
  readonly behind: string;
}

/** How many counts one request forgets at most, so that none pays for a rush that is over. */
const FORGET_AT_ONCE = 4;
/** How many go to their place at most before one is found that has to make room, for the same reason. */
const MOVE_AT_ONCE = 100;
/** So far apart are a quota of which nothing is used and one that is used up, among those that end together. */
const QUOTA_RANKS_MS = 1_000_000;

/**
 * The callers of one limit. A count is forgotten when nothing of it is used any more. When there are too many,
 * the one goes that has used least, and never one with open places.
 */
export class LimitCounts implements Counts {
  readonly #byKey = new Map<string, Kept>();
  /** The counts whose keys fit into the frame. To put a key together costs more than to find a count by its caller. */
  readonly #byCaller = new Map<string, Kept>();
  #frame: KeyFrame | undefined;
  /**
   * In the order in which they would be back to nothing at the pace: who has used least comes first. At a quota those
   * whose period is over come before all others.
   */
  readonly #atPace = new BySecond<Kept>();
  /**
   * Back to nothing at the pace, and still counted exactly, or kept for the length of the next block. They matter
   * least, so they go before the others.
   */
  readonly #almostOver = new BySecond<Kept>();
  readonly #maxCallers: number;
  readonly #whenFull: () => void;

  constructor(maxCallers: number, whenFull: () => void) {
    this.#maxCallers = maxCallers;
    this.#whenFull = whenFull;
    beginWithFraction();
  }

  get size(): number {
    return this.#byKey.size + this.#byCaller.size;
  }

  /** From now on a count is found by its caller too. */
  frameKeys(frame: KeyFrame): void {
    const { before = "", behind = "" } = this.#frame ?? {};
    const byKey = [...this.#byKey].map(([key, kept]) => ({ key, kept }));
    const byCaller = [...this.#byCaller].map(([caller, kept]) => ({
      key: before + caller + behind,
      kept,
    }));
    this.#frame = frame;
    const known = [...byKey, ...byCaller];
    for (const { kept } of known) this.#forget(kept);
    for (const { key, kept } of known) {
      const { among, name } = this.#find(key);
      this.#stand(add(among, name, kept));
    }
  }

  get(key: string, foundBy?: string): Kept | undefined {
    if (foundBy !== undefined) return this.#byCaller.get(foundBy);
    const { among, name } = this.#find(key);
    return among.get(name);
  }

  /**
   * Keeps a count that was read just now, and makes room for it when it is new. Who comes again drops nobody, also while
   * there are a few too many.
   */
  put(key: string, count: Count, foundBy?: string): void {
    if (isKept(count)) {
      this.#stand(count);
      this.forgetOver(count.at);
    } else if (foundBy !== undefined) this.#put(this.#byCaller, foundBy, count);
    else {
      const { among, name } = this.#find(key);
      this.#put(among, name, count);
    }
  }

  #put(among: Map<string, Kept>, name: string, count: Count): void {
    const now = count.at;
    const known = among.get(name);
    if (openUnits(count) > 0 || keptForMs(count) > 0) {
      const kept = known === undefined ? add(among, name, count) : replace(known, count);
      this.#stand(kept);
      this.forgetOver(now);
      this.#makeRoomFor(kept, now);
      return;
    }
    if (known !== undefined) this.#forget(known);
    this.forgetOver(now);
  }

  /** Forgets counts of which nothing is used any more, at most so many. */
  forgetOver(now: number, atMost = FORGET_AT_ONCE): void {
    let forgotten = 0;
    while (forgotten < atMost && this.#forgetFirstOver(now)) forgotten++;
  }

  /** Where a count of this key is, or would be. */
  #find(key: string): { readonly among: Map<string, Kept>; readonly name: string } {
    if (this.#frame !== undefined) {
      const { before, behind } = this.#frame;
      if (key.startsWith(before) && key.endsWith(behind))
        return {
          among: this.#byCaller,
          name: key.slice(before.length, key.length - behind.length),
        };
    }
    return { among: this.#byKey, name: key };
  }

  /**
   * Most requests only move the end of a count to a later time. Then it stays where it stands, and goes to its place when
   * it gets to the front.
   */
  #stand(kept: Kept): void {
    const { line, second } = kept;
    const hasOpenPlaces = openUnits(kept) > 0;
    const endsIn = secondAt(kept.at + endAtPaceMs(kept));
    if (line === this.#atPace && endsIn >= second && !hasOpenPlaces) {
      kept.isStale = true;
      return;
    }
    line?.remove(second, kept);
    kept.line = undefined;
    if (!hasOpenPlaces) stand(kept, this.#atPace, endsIn);
  }

  #makeRoomFor(added: Kept, now: number): void {
    for (let i = 0; i < FORGET_AT_ONCE && this.size > this.#maxCallers; i++) {
      const first = this.#leastUsed(added);
      if (first === undefined) return;
      this.#forget(first);
      if (endsAt(first) > now) this.#whenFull();
    }
  }

  #forgetFirstOver(now: number): boolean {
    return this.#forgetFirst(this.#almostOver, now) || this.#forgetFirst(this.#atPace, now);
  }

  #forgetFirst(line: BySecond<Kept>, now: number): boolean {
    if (!isOver(line.earliest, now)) return false;
    const first = line.first();
    if (first === undefined || !isOver(first.second, now)) return false;
    if (line === this.#atPace && this.#movesBack(first)) return true;
    if (endsAt(first) > now) {
      line.remove(first.second, first);
      stand(first, this.#almostOver, secondAt(endsAt(first)));
    } else this.#forget(first);
    return true;
  }

  /** Sends one from the front to its place when it has been asked about since. Answers whether it had to go. */
  #movesBack(first: Kept): boolean {
    if (!first.isStale) return false;
    this.#atPace.remove(first.second, first);
    stand(first, this.#atPace, secondAt(first.at + endAtPaceMs(first)));
    return true;
  }

  /**
   * Not the one that was `added` just now when nobody else can go, and nobody while many still have to go to their place:
   * then there are a few too many for a while.
   */
  #leastUsed(added: Kept): Kept | undefined {
    const first = this.#almostOver.first() ?? this.#firstAtPace();
    const candidates = this.#almostOver.size + this.#atPace.size;
    return first === added && candidates === 1 ? undefined : first;
  }

  #firstAtPace(): Kept | undefined {
    for (let i = 0; i < MOVE_AT_ONCE; i++) {
      const first = this.#atPace.first();
      if (first === undefined || !this.#movesBack(first)) return first;
    }
    return undefined;
  }

  #forget(kept: Kept): void {
    kept.line?.remove(kept.second, kept);
    const { name } = kept;
    if (this.#byCaller.get(name) === kept) this.#byCaller.delete(name);
    else this.#byKey.delete(name);
  }
}

/**
 * V8 cuts a piece out of a text by pointing into it, so the whole header out of which an app has cut its caller would stay
 * in memory with the name. Put together from two parts it is a text of its own. From Node 26 on a `Map` does that for its
 * keys by itself, before that it doesn't.
 */
function writeOut(text: string): string {
  return [text.slice(0, 1), text.slice(1)].join("");
}

/**
 * How long until nothing would be used any more if all of it drained at the pace, and until a block ends. The more,
 * the more was used. Nothing of a quota drains, so it is the end of its period, and a little later the more was used.
 */
export function endAtPaceMs(count: Count): number {
  const { at, microsecondsPerUnit, size, charges, extras } = count;
  if (extras?.period !== undefined) {
    const { period } = extras;
    const usedPart = Math.min(1, period.used / Math.max(1, size));
    return period.endsAt - at + QUOTA_RANKS_MS * usedPart;
  }
  const atPace = Math.max(
    drainMs(readLevel(count), size),
    msFor(chargedUnits(charges), microsecondsPerUnit),
  );
  return extras?.block === undefined ? atPace : Math.max(atPace, extras.block.until - at);
}

/** When nothing of a count has to be remembered any more. */
function endsAt(count: Count): number {
  return count.at + keptForMs(count);
}

function secondAt(ms: number): number {
  return Math.floor(ms / 1000);
}

function isOver(second: number, now: number): boolean {
  return (second + 1) * 1000 <= now;
}

function stand(kept: Kept, line: BySecond<Kept>, second: number): void {
  kept.line = line;
  kept.second = second;
  kept.isStale = false;
  line.add(second, kept);
}

/** Is it the very object that `LimitCounts` keeps, changed where it stands? Whoever makes a new count of it leaves out its name. */
function isKept(count: Count): count is Kept {
  return "name" in count && count.name !== plainObject["name"];
}

function add(among: Map<string, Kept>, name: string, count: Count): Kept {
  const kept = createKept(writeOut(name), count);
  among.set(kept.name, kept);
  return kept;
}

function createKept(name: string, count: Count): Kept {
  const { at, used, microsecondsPerUnit, size, charges, extras } = count;
  return {
    at,
    used,
    microsecondsPerUnit,
    size,
    charges,
    extras,
    name,
    line: undefined,
    second: 0,
    isStale: false,
    previous: undefined,
    next: undefined,
  };
}

function replace(kept: Kept, count: Count): Kept {
  kept.at = count.at;
  kept.used = count.used;
  kept.microsecondsPerUnit = count.microsecondsPerUnit;
  kept.size = count.size;
  kept.charges = count.charges;
  kept.extras = count.extras;
  return kept;
}

/**
 * What is used begins with 0 and gets a fraction later. V8 stores the two in different ways, so at the first fraction it
 * has to change over all counts that exist, and to compile again what works on them. When the very first count of a process
 * has a fraction, it never has to, and every later request is a little cheaper too. The pace is a whole number at most
 * limits, and takes less memory as one.
 */
function beginWithFraction(): void {
  const first = emptyCount({ microsecondsPerUnit: 1, size: 1, countsForMs: 0 }, 0.5);
  first.used = 0.5;
  createKept("", first);
}
