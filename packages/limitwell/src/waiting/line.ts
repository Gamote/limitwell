import { callerInLine, takesTurns } from "../claims/caller-in-line.js";
import { type Claim, type ClaimPart, partAt } from "../claims/claim.js";
import { comesTooLate } from "../claims/verdict.js";
import { LimitKind } from "../limits/limit.js";
import type { Cancel } from "../platform/timers.js";
import type { Reason } from "../reports/answer.js";
import type { StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import type { Entries } from "./entries.js";
import { RoomForecast } from "./room-forecast.js";
import { type InRound, Leaving, Rounds, takeOut } from "./rounds.js";

/** A refusal that a line can tell somebody who waits. */
export interface LineRefusal {
  readonly reason: Reason;
  readonly part?: ClaimPart | undefined;
  readonly waitMs?: StoreLimitAnswer["waitMs"];
  /** It is known that the limit is full, without another question. Then this is when all of it is there again. */
  readonly fullAgainMs?: number;
}

/** All requests that name nobody are taken for one caller. */
export const NOBODY = "nobody";

/** Somebody whose turn comes too late, and how long it would take. */
export interface Late {
  readonly waiter: Waiter;
  readonly waitMs: number;
}

/** When somebody gets in who stands behind everybody. */
interface BehindAll {
  readonly entries: Entries;
  /** What the line had heard, and the size, when this was worked out. */
  readonly changes: number;
  readonly size: number;
}

/** A claim that has no answer yet. */
export interface Waiter extends InRound {
  readonly claim: Claim;
  line: Line | undefined;
  /** The line for which it asks the store right now. By the time of the answer it may stand in another one. */
  asksFor: Line | undefined;
  /** Something changed at a limit while it asked, so its answer may be older than the change. */
  isAnswerOld: boolean;
  /** What it needs at its line, while its question counts there as one that is under way. */
  unitsUnderWay: number;
  /** Set when nobody knew at its coming when it would be its turn: until then it may wait. */
  unjudgedUntil: number | undefined;
  /** Ends its wait when there was no room in time. */
  cancelTimeout: Cancel | undefined;
  /** The latest end of a shorter time at another of its limits, at which it has looked. */
  looksUntil: number;
  letIn(isCounted: boolean): void;
  /** Something went wrong that nobody expected. */
  fail(error: unknown): void;
  refuse(refusal: LineRefusal): void;
}

/**
 * The requests of one caller that wait at one limit, in the order in which they came, or of all callers where they share
 * it, who may take turns. The one in front asks the store.
 * Every answer says how much is left, and so many from the front ask next, all at once.
 */
export class Line {
  readonly key: string;
  readonly limitName: string;
  /**
   * In the order of the rounds that they know. The first one of each caller always knows its own, so the one in front is
   * right. The others learn theirs when somebody asks for the whole order, since a thousand may give up at one moment.
   */
  readonly #waiters: Waiter[] = [];
  readonly forecast = new RoomForecast();
  /** How many ask the store right now, for themselves or by looking for the line. */
  asking = 0;
  /** Units that the last answer left, less what has gone to ask since. */
  free = 0;
  /** When the front may ask again, also when that moment has come. 0 when nobody knows. */
  roomAt = 0;
  /** Something changed while somebody asked, so that answer may be older than the change. */
  mustAskAgain = false;
  /** How often it was looked at since somebody got in. */
  looks = 0;
  /** After how long the store wants to be asked again. */
  lookAgainMs: number | undefined;
  /** The limit as the first one had it, for a look at a line that has become empty. */
  readonly firstLimit: StoreLimit;
  cancelTimer: Cancel | undefined;
  /** Absent where they stand in the order of arrival. */
  readonly #rounds: Rounds<Waiter> | undefined;
  /** What all of them need together. */
  #units = 0;
  /** What all of those need together who ask right now. */
  #unitsUnderWay = 0;
  /** How many of them came while nobody knew when it would be their turn. */
  #unjudged = 0;
  /** What a new one has to know where units count exactly. It holds for all who come before something changes. */
  #behindAll: BehindAll | undefined;

  constructor(part: ClaimPart) {
    this.key = part.limit.key;
    this.limitName = part.name;
    this.firstLimit = part.limit;
    this.#rounds = takesTurns(part) ? new Rounds() : undefined;
  }

  /** Does it know when whose turn comes? Not after something has changed, until the next answer. */
  get isSure(): boolean {
    return this.forecast.isKnown && !this.mustAskAgain;
  }

  get mustJudge(): boolean {
    return this.#unjudged > 0;
  }

  get waiters(): readonly Waiter[] {
    return this.#inOrder();
  }

  #inOrder(): Waiter[] {
    if (this.#rounds?.settle())
      this.#waiters.sort(
        (one, other) => one.round - other.round || one.claim.arrivedAt - other.claim.arrivedAt,
      );
    return this.#waiters;
  }

  get front(): Waiter | undefined {
    return this.#waiters[0];
  }

  partAtLine(waiter: Waiter): ClaimPart | undefined {
    return partAt(waiter.claim, this.key);
  }

  unitsAtLine(waiter: Waiter): number {
    return this.partAtLine(waiter)?.limit.units ?? 0;
  }

  /** Where this one stands, or would stand. */
  placeFor(waiter: Waiter): number {
    const { length } = this.#inOrder();
    return this.#findPlace(this.#spotFor(waiter), length);
  }

  /** Among the first `many` of them. */
  #findPlace(spot: Spot, many: number): number {
    // Most come to the end, and else it is found by halving, since the line is in this order.
    let [from, to] = [0, many];
    for (let at = to - 1; from < to; at = (from + to) >> 1) {
      const one = this.#waiters[at];
      if (one !== undefined && isBefore(spot, this.#spotFor(one))) to = at;
      else from = at + 1;
    }
    return from;
  }

  /** Who it belongs to, where several callers share this line. */
  callerAt(waiter: Waiter): string {
    const part = this.partAtLine(waiter);
    return (part && callerInLine(part, waiter.claim)) ?? NOBODY;
  }

  #spotFor(waiter: Waiter): Spot {
    const { claim, line, round } = waiter;
    const { arrivedAt } = claim;
    if (this.#rounds === undefined) return { round: 0, arrivedAt };
    if (line === this) return { round, arrivedAt };
    return { round: this.#rounds.roundFor(this.callerAt(waiter), waiter), arrivedAt };
  }

  /** Would this one stand before everybody who waits? */
  isFirst(waiter: Waiter): boolean {
    const { front } = this;
    return front !== undefined && isBefore(this.#spotFor(waiter), this.#spotFor(front));
  }

  /** Did somebody who waits here come before this one? Of two who came at the same moment, neither lets the other go first. */
  hasEarlier(waiter: Waiter): boolean {
    const { front } = this;
    return front !== undefined && isBefore(this.#spotFor(front), this.#spotFor(waiter));
  }

  /**
   * Is so much `left` enough for this one and for those before it? By the same rule `Lines` lets them ask. So nobody comes
   * here for want of room and is sent back at once.
   */
  hasRoomFor(waiter: Waiter, left: number): boolean {
    const spot = this.#spotFor(waiter);
    let free = left - this.unitsAtLine(waiter);
    for (const one of this.#inOrder()) {
      if (free < 0 || isBefore(spot, this.#spotFor(one))) break;
      free -= this.unitsAtLine(one);
    }
    return free >= 0;
  }

  /**
   * When it is the turn of somebody with this limit who stands behind the first `ahead`, by what the line has heard.
   * Absent for all but a rate, since nobody knows when work ends.
   */
  turnBehind(ahead: number, limit: StoreLimit, now: number): number | undefined {
    if (limit.kind !== LimitKind.RATE) return undefined;
    const isAtEnd = limit.countsForMs > 0 && ahead === this.#waiters.length;
    const entries = isAtEnd
      ? this.#entriesOfAll(limit, now)
      : this.#entriesOfFirst(ahead, limit, now);
    return entries.timeFor(limit.units, Math.max(this.roomAt, now));
  }

  /** The same for somebody who waits here. */
  turnFor(waiter: Waiter, limit: StoreLimit, now: number): number | undefined {
    if (limit.kind !== LimitKind.RATE) return undefined;
    const ahead = waiter === this.front ? 0 : this.#inOrder().indexOf(waiter);
    return this.turnBehind(ahead, limit, now);
  }

  #entriesOfAll(limit: StoreLimit, now: number): Entries {
    const { changes } = this.forecast;
    const known = this.#behindAll;
    if (known?.changes === changes && known.size === limit.size) return known.entries;
    const entries = this.#entriesOfFirst(this.#waiters.length, limit, now);
    this.#behindAll = { entries, changes, size: limit.size };
    return entries;
  }

  #entriesOfFirst(count: number, limit: StoreLimit, now: number): Entries {
    const entries = this.forecast.entries(limit, now);
    if (limit.countsForMs === 0 && this.front !== undefined && count > 0) {
      const first = this.unitsAtLine(this.front);
      entries.add(first);
      entries.add(this.#unitsOfFirst(count) - first);
    } else
      for (const waiter of this.#waiters.slice(0, count)) entries.add(this.unitsAtLine(waiter));
    return entries;
  }

  /** From the nearer end. Most come to the end of a line, however long it is. */
  #unitsOfFirst(count: number): number {
    const isNearEnd = count > this.#waiters.length / 2;
    const others = isNearEnd ? this.#waiters.slice(count) : this.#waiters.slice(0, count);
    const units = others.reduce((all, waiter) => all + this.unitsAtLine(waiter), 0);
    return isNearEnd ? this.#units - units : units;
  }

  /** It knows again when whose turn comes. Who came meanwhile, and for whom does that come too late? */
  takeLate(now: number): readonly Late[] {
    const waiters = this.#inOrder();
    const last = waiters.at(-1);
    const limit = last === undefined ? undefined : this.partAtLine(last)?.limit;
    if (limit === undefined) return [];
    let place = waiters.length;
    while (this.#unjudged > 0 && place > 0)
      if (waiters[--place]?.unjudgedUntil !== undefined) this.#unjudged--;
    const entries = this.#entriesOfFirst(place, limit, now);
    const late: Late[] = [];
    for (const waiter of waiters.slice(place)) {
      const { unjudgedUntil } = waiter;
      waiter.unjudgedUntil = undefined;
      const units = this.unitsAtLine(waiter);
      const turn = entries.timeFor(units, Math.max(this.roomAt, now));
      // Whoever asks is told by its own answer.
      if (
        unjudgedUntil !== undefined &&
        comesTooLate(turn, unjudgedUntil) &&
        waiter.asksFor === undefined
      )
        late.push({ waiter, waitMs: Math.ceil(turn - now) });
      else entries.add(units);
    }
    return late;
  }

  /** The same for somebody who has asked, and would get in at this moment if nobody stood ahead. */
  turnAfter(aloneAt: number, ahead: number, limit: StoreLimit, now: number): number | undefined {
    const turn = this.turnBehind(ahead, limit, now);
    if (turn === undefined) return undefined;
    return ahead === 0 ? aloneAt : Math.max(aloneAt, turn);
  }

  stopTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  /** What an answer of the store means for the line. */
  hear({ room, left, waitMs }: StoreLimitAnswer, now: number): void {
    this.stopTimer();
    this.free = room ? Math.max(0, left - this.#unitsUnderWay) : 0;
    if (room) return;
    this.roomAt = typeof waitMs === "number" && waitMs > 0 ? now + waitMs : 0;
  }

  /** What the store told somebody who stands behind the front, or goes there. */
  hearFromBehind(answer: StoreLimitAnswer, now: number): void {
    const { front, roomAt } = this;
    this.hear(answer, now);
    const limit = front === undefined ? undefined : this.partAtLine(front)?.limit;
    if (limit === undefined) return;
    // The front may need more than that one, and then its time comes later. When nobody knows it, that stays so.
    this.roomAt = Math.min(roomAt, this.forecast.entries(limit, now).timeFor(limit.units));
  }

  /** `unjudgedUntil` is how long it may wait, when nobody knows yet when it is its turn. */
  add(waiter: Waiter, place: number, unjudgedUntil: number | undefined): void {
    const waiters = this.#waiters;
    const units = this.unitsAtLine(waiter);
    if (place === waiters.length) {
      waiters.push(waiter);
      this.#behindAll?.entries.add(units);
    } else {
      waiters.splice(place, 0, waiter);
      this.#behindAll = undefined;
    }
    this.#rounds?.join(this.callerAt(waiter), waiter);
    this.#units += units;
    waiter.unjudgedUntil = unjudgedUntil;
    if (unjudgedUntil !== undefined) this.#unjudged++;
  }

  remove(waiter: Waiter, leaving: Leaving): void {
    this.endQuestion(waiter);
    this.#behindAll = undefined;
    if (leaving !== Leaving.GAVE_UP) this.#inOrder();
    takeOut(this.#waiters, waiter === this.front ? 0 : this.#waiters.indexOf(waiter));
    this.#units -= this.unitsAtLine(waiter);
    if (waiter.unjudgedUntil !== undefined) this.#unjudged--;
    const next = this.#rounds?.leave(this.callerAt(waiter), waiter, leaving);
    if (next !== undefined) this.#moveUp(next);
    if (leaving === Leaving.GOT_IN) this.#rounds?.reach(waiter, this.front);
  }

  /** Its round is no later than the one it had before. */
  #moveUp(waiter: Waiter): void {
    const from = this.#waiters.indexOf(waiter);
    const to = this.#findPlace(this.#spotFor(waiter), from);
    if (to < from) this.#waiters.splice(to, 0, ...this.#waiters.splice(from, 1));
  }

  /** As many from the front as there is room for, and `most` of them at once. */
  findNext(most: number): readonly Waiter[] {
    const found: Waiter[] = [];
    let { free } = this;
    for (const waiter of this.#inOrder()) {
      if (free === 0 || found.length === most) break;
      if (waiter.unitsUnderWay > 0) continue;
      free -= this.unitsAtLine(waiter);
      if (free < 0) break;
      found.push(waiter);
    }
    return found;
  }

  /** This one asks the store from now on. */
  beginQuestion(waiter: Waiter): void {
    const units = this.unitsAtLine(waiter);
    this.free = Math.max(0, this.free - units);
    // Its answer says when it may pass instead.
    if (waiter === this.front) this.roomAt = 0;
    waiter.unitsUnderWay = units;
    this.#unitsUnderWay += units;
  }

  /** What this one was told holds without it, so the line can go on. */
  endQuestion(waiter: Waiter): void {
    this.#unitsUnderWay -= waiter.unitsUnderWay;
    waiter.unitsUnderWay = 0;
  }

  /** Somebody got in, or waits elsewhere now. What the store said then holds for the next. */
  hearAfterEntry(limit: StoreLimit, answer: StoreLimitAnswer | undefined, now: number): void {
    this.looks = 0;
    if (answer === undefined) return;
    const next = this.#waiters.find(({ unitsUnderWay }) => unitsUnderWay === 0);
    const nextLimit = next === undefined ? undefined : this.partAtLine(next)?.limit;
    if (nextLimit === undefined) return;
    if (nextLimit.size !== limit.size) {
      // The limit was changed meanwhile, and this answer says nothing about the other size.
      this.free = 0;
      this.mustAskAgain = true;
      return;
    }
    this.hear({ ...answer, room: true }, now);
    const { waitMs: _, ...charged } = answer;
    this.forecast.hear(charged, limit, true, now);
    if (limit.countsForMs === 0) {
      if (limit.microsecondsPerUnit > 0)
        this.roomAt = this.forecast.entries(nextLimit, now).timeFor(nextLimit.units);
      return;
    }
    const fits = nextLimit.units <= this.free;
    this.roomAt = fits ? 0 : this.forecast.entries(nextLimit, now).timeFor(nextLimit.units);
    if (!fits && !this.forecast.isKnown && limit.kind === LimitKind.RATE) this.mustAskAgain = true;
  }
}

/** Where somebody stands in a line. */
interface Spot {
  /** 0 for everybody where callers don't take turns. */
  readonly round: number;
  readonly arrivedAt: number;
}

function isBefore(one: Spot, other: Spot): boolean {
  return compare(one, other) < 0;
}

function compare(one: Spot, other: Spot): number {
  return one.round - other.round || one.arrivedAt - other.arrivedAt;
}
