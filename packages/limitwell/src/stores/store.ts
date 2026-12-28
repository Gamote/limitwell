import type { BlockSettings } from "../limits/block.js";
import type { Periods } from "../limits/calendar.js";
import type { Duration } from "../limits/duration.js";
import type { LimitKind } from "../limits/limit.js";
import type { PlatformAbortSignal } from "../platform/abort.js";

/** One limit, as a request asks for it. */
export interface StoreLimit {
  /** Which rules hold. A RATE and a QUOTA only count: they have no places, and only their costs are corrected. */
  readonly kind: LimitKind;
  /** The names of the limiter and of the limit, for a store that keeps room for each limit apart. */
  readonly limiter: string;
  readonly name: string;
  /**
   * Which count this is. The same text in every process. For RATE and FAILURES it also carries the size of
   * the limit, roughly, so that a limit that has changed much gets a count of its own, and one count never sees
   * two sizes of which one is more than twice the other. For a limit that counts exactly it carries the exact
   * period too, and one count never sees two `groupMs`. For a QUOTA it carries no size: one count goes on with any
   * other, larger or smaller.
   */
  readonly key: string;
  /** What this request takes. Whole, 0 or more. A request that takes 0 is charged like any other, and has no place. */
  readonly units: number;
  /** The most it holds: the limit itself, its burst, or how much may be open. 0 or more. */
  readonly size: number;
  /**
   * How long one unit takes to drain, also a fraction. 0 for CONCURRENCY and QUOTA. The store keeps it beside the
   * count: what is used drains with the one it was counted with, until something is charged again: a request, or a
   * failure when its place ends. A refused request and a correction leave it as it is. A pause goes on with the one
   * that the count has. Where nothing is used, a pause or a correction brings that of its own limit.
   */
  readonly microsecondsPerUnit: number;
  /**
   * The period of a RATE or FAILURES without a burst, and 0 for every other limit. Then what is charged counts
   * in full for so long from its charge, and not at all afterwards, instead of draining. A correction keeps the
   * time of its charge, also after one to 0. Once that time is over, a lower cost changes nothing, and what a higher
   * one adds counts from now.
   *
   * When a higher cost lifts the count above the size, it is paid back at the pace: what is used from then on is
   * also kept as a level that drains, beginning with what the charges of the last period would have left there,
   * and a request has to fit under both. A charge from before that level gives back to the exact count alone. When
   * the level is back to 0, only the exact count goes on. After a pause it is the same.
   */
  readonly countsForMs: number;
  /**
   * Only beside `countsForMs`: until when a charge counts is rounded up to a multiple of so many milliseconds,
   * so that those which end together can be kept as one. So a store keeps about 120 of them for a caller at most.
   */
  readonly groupMs: number;
  /**
   * Only for a QUOTA: when the period before this one began, this one, the next one, and when that ends, in
   * milliseconds since 1970. Units count until the end of their period, and then none of them does.
   *
   * The limiter works them out, since a store knows no time zones, and the store takes the period that its own clock is
   * in. When that is none of them, a check, a look and a reset fail, as if the store were away. A count whose period
   * isn't over goes on to its own end, also when these say something else: another process may have another table of
   * time zones. Only one whose period hasn't begun, and that itself began more than an hour later than now, is no count
   * any more: then the clock was wrong.
   *
   * A correction holds for the period of its charge, and changes nothing once that is over. After a reset, a lower cost
   * of an earlier charge gives nothing back. So a mark needs the end of the period, the time of the charge and the most
   * that can be given back, and a count the time when it began. That goes back with the clock, or a charge that is made
   * then would seem to be from before the count.
   */
  readonly periods?: Periods | undefined;
  /**
   * Only for a RATE or FAILURES whose requests each take 1, and never beside `enforced: false`: once the limit was
   * passed, nobody passes for a while. For so long there is no room, and nothing is left.
   *
   * It begins with the first check that finds no room because of what was used, whatever other limits say. It doesn't
   * begin with a request that never fits, during a pause, or when only open places are in the way. For FAILURES it
   * begins already with the failure after which no other attempt fits, but not with an attempt whose end nobody told:
   * the next check that finds no room begins it then. A look begins none.
   *
   * It lasts `firstMs`, twice as long after each block before it, `mostMs` at most, and at least until nothing is used
   * any more. `mostMs` after its end it is forgotten, and the next one is a first one again. Whatever is refused, ends
   * or arrives again during a block changes nothing about it. When the clock goes back, it lasts as long as it did. A
   * limit that is asked without a `block` has nothing to do with one that is there, and leaves it alone.
   */
  readonly block?: BlockSettings | undefined;
  /**
   * Only for a CONCURRENCY limit that lets requests wait: 0 from somebody new, and from somebody who waits the time since
   * their request came. Each process has a line of its own, and only the first one of a line looks with more than 0.
   * Absent also from somebody who only asks what is free, whoever is next.
   *
   * With it a store can let the line go first whose first one came earliest. Where there isn't enough for both, it keeps
   * the room for that line, also while that is less than the first one needs, and so tells everybody else that there is
   * no room and nothing left. But for two seconds after its last look at most, since its process may be gone. A store
   * that leaves it alone lets in whoever asks first.
   */
  readonly waitedMs?: number | undefined;
  /** True for a limit that counts exactly and lets requests wait: when it has no room, the answer says `frees`. */
  readonly tellFrees: boolean;
  /** False for a limit that only watches: it never decides, and is charged only when every limit has room. */
  readonly enforced: boolean;
}

/** One request, to be decided at all of its limits together. */
export interface StoreCheck {
  /** Which process asks. Random for each limiter that is created. */
  readonly process: string;
  /** Counts up with every call of this process that has a number. A store sees a repeated call by it. */
  readonly number: number;
  /** At most one with the same `key`. */
  readonly limits: readonly StoreLimit[];
  /** How long a place lives without being renewed. */
  readonly placeLastsMs: number;
}

/** Stands for a time that never comes: the units are more than the size. */
export const NEVER = "NEVER";

/** What a store says about one limit. Its times may be fractions, and are never below 0. */
export interface StoreLimitAnswer {
  /** The units fitted when they were asked for, and weren't kept for a line that has waited longer. */
  readonly room: boolean;
  /** True when the request is counted at this limit, also when it took 0 units. */
  readonly charged: boolean;
  /** What is left after this check, and for a look what is left now. Whole, 0 or more. 0 in a pause or a block. */
  readonly left: number;
  /**
   * When asking again can succeed: whoever waits exactly this long gets in, if nobody else was faster. 0 when there
   * is room. Add nothing for a timer that is early: the limiter does that.
   * `NEVER` when the units are more than the size. Absent when the store can't know, because only open places are
   * in the way.
   */
  readonly waitMs?: number | typeof NEVER;
  /**
   * Only for a look with more than 0 in `waitedMs`: in how many milliseconds to look again, from 50 to 1000. It promises
   * no room, unlike `waitMs`. Absent, the limiter looks at its own pace.
   */
  readonly lookAgainMs?: number;
  /**
   * When nothing is used any more, also what may pass only later because of a pause: at a size of 0 that is the end of
   * the pause. Not before a block ends. Open places don't count.
   */
  readonly fullAgainMs: number;
  /**
   * For the store only: what it needs to correct this charge later. The limiter hands it back unread. Empty when
   * nothing was charged.
   */
  readonly mark: string;
  /** With `tellFrees`, when there is no room: in how many milliseconds how many units stop counting, soonest first. */
  readonly frees?: readonly (readonly [ms: number, units: number])[];
}

/** What a store says about a request. */
export interface StoreAnswer {
  /** Every enforced limit had room. Then each of them has been charged, and otherwise nothing was. */
  readonly admitted: boolean;
  /** In the order asked. */
  readonly limits: readonly StoreLimitAnswer[];
}

/** One limit's part of a piece of work that has ended. */
export interface StorePart {
  /** As it was checked. For a second correction, its `units` are what the first one left. */
  readonly limit: StoreLimit;
  /** The mark that the store gave last for this charge. */
  readonly mark: string;
  /**
   * What it cost in the end, in units. For RATE and QUOTA: more than was taken is added, also beyond the size; less is
   * given back, but at most what has not drained by itself. How much that is may be a little off when the limit has
   * another size since the charge, or was forgotten by a reset. For FAILURES: this is added to the count when the
   * place ends. For CONCURRENCY it is not read.
   */
  readonly cost: number;
}

/** The end of one piece of work, or a cost that turned out different. */
export interface StoreFinish {
  /** The one that took them. */
  readonly process: string;
  /** Of this call. A repeated one has the same. */
  readonly number: number;
  /** The `number` of the check that took them. */
  readonly check: number;
  /** Limits at which that check was charged, or may have been when its answer was lost. One at least. */
  readonly parts: readonly StorePart[];
}

/** The place that one piece of work has at one limit. */
export interface StorePlace {
  /** The `number` of the check that took it. */
  readonly check: number;
  /** As it was checked, so its `units` are those of the place. */
  readonly limit: StoreLimit;
  /** Put it back when it is gone, without asking whether there is room. */
  readonly putBack: boolean;
}

/** Says which work of a process still runs. */
export interface StoreRenew {
  /** The one whose work it is. */
  readonly process: string;
  readonly places: readonly StorePlace[];
  /** How long they live from now on. */
  readonly placeLastsMs: number;
}

/** Closes one limit for a while. */
export interface StorePause {
  /** Which process asks. */
  readonly process: string;
  /** Of this call. A repeated one has the same. */
  readonly number: number;
  readonly limit: StoreLimit;
  /** How long from now on. In a repeated call it can be less, since some of it is over. */
  readonly ms: number;
}

/** Lets callers begin anew. */
export interface StoreReset {
  /** Which process asks. */
  readonly process: string;
  /** Of this call. A repeated one has the same. */
  readonly number: number;
  /** At most 100. */
  readonly limits: readonly StoreLimit[];
}

/**
 * What the limiter knows about a call that a store may use. Pass on the call itself or its `signal`: a copy, as
 * `{ ...call }` makes, has none.
 */
export interface StoreCall {
  /** Aborts when nobody waits for the answer any more. The call may still take effect. */
  readonly signal: PlatformAbortSignal;
}

/**
 * Says that counts can be dropped, or were, so limits may be looser than they say. `limiter` and `limit` name whose they
 * are. Without them every limiter that uses the store is told. Say the same thing in the same words each time: the log
 * then gets it once an hour.
 */
export type StoreNotice = (
  message: string,
  about?: { readonly limiter: string; readonly limit?: string },
) => void;

/** For so long a store remembers a call that has a `process` and a `number`, since it can arrive twice. Two minutes. */
export const REMEMBER_CALLS_MS = 120_000;

/**
 * Where counts are kept. `memory()` is one, and an app can write its own: `limitwell/store-suite` holds the tests that
 * every store passes. No error of a store ever reaches a caller.
 *
 * Rules for every store:
 * - One `check` is one step. No other call sees or changes the same counts while it runs.
 * - Time is the store's own clock. No time from the limiter is ever compared with it, but for the `periods` of a quota.
 * - When that clock goes back, nobody gets in because of it, and from then on nothing counts for longer than its period,
 *   and no place that nobody renews lasts longer than it was to. What was over already may count once more within
 *   that time, since a store may not have removed it yet. A quota goes by its `periods` instead.
 * - All keys are given ready to use: hashed, and different for each app, limiter, limit and kind.
 * - Every number has been checked by the limiter before it comes here. A size is at most a million million, and what
 *   one request takes or costs at most one more, so 32 bits are too few. A count can be larger than its size.
 * - An answer that makes no sense counts as a failure of the store: a field that is missing or below 0, a request that
 *   was let in without a charge at each enforced limit, or refused although each of them has room.
 * - A count that is back to 0 is no count: nothing of it is remembered, but for a block. What a later correction has to
 *   know stands in its mark.
 * - A store with limited room keeps it for each limit apart. When it is full, the count goes that has used least,
 *   by units times `microsecondsPerUnit`, and never one with open places. Otherwise a caller who has used up a
 *   limit gets rid of its count by sending requests under other names. What counts exactly is ranked in the same
 *   way, as if it had drained since it was used last, although it still counts in full. A block ranks like the time
 *   that it still lasts. At a quota the count goes first whose period is over, and then the one of which the smallest
 *   part is used.
 * - A store is shared when its counts outlive the process that made them, also when only one process uses it. Then a
 *   place ends when nobody has renewed it for as long as it was to last, and a call can arrive twice.
 * - A store around another one hands on its `keptIn`, `findNotices` and `onNotice`, and no second one stands around it.
 * - A place is there once, under its `process` and the number of its `check`, however often and in whichever order a check
 *   and a renewal bring it. A check may be refused because its own place, which a renewal has put back before, fills the
 *   limit. Ending a place that isn't there changes nothing.
 * - Calls of one process may overtake each other, so a check or a renewal that failed or was given up can arrive after
 *   the end of its place. The limiter ends that place once more: when the answer comes, or else within ten seconds. A
 *   store doesn't have to remember ends.
 */
export interface Store {
  /** What people call it, such as "Redis", for `explain` and for notices. */
  readonly name?: string;
  /** The longest a request waits for one answer. Default: half a second. */
  readonly deadline?: Duration | undefined;

  /**
   * Decides all limits of one request together. In a shared store the same `process` and `number` again within
   * `REMEMBER_CALLS_MS`, or until its answer has arrived, answers as admitted when the first was, and charges nothing.
   * `charged` and the marks are those of the first time, since a correction has to find what was charged then, and all
   * else is as it is now. When the first was refused, it is decided anew.
   *
   * A place of FAILURES that ended because nobody renewed it is a failure from the time it ended; the store
   * remembers it for as long as it matters.
   */
  check(check: StoreCheck, call: StoreCall): Promise<StoreAnswer>;

  /**
   * Ends places and corrects charges. Ending a place works on a store that is full. Answers a mark for each part, in
   * order, for the next correction of the same charge: when units were added, that many can be given back from now on,
   * and what of the charge hadn't drained by then. A correction that is the first thing after a pause counts as if it
   * had come during the pause: one request passes, whatever it costs.
   *
   * The limiter sends it again, with the same `process` and `number`, when an answer was late or lost. Within
   * `REMEMBER_CALLS_MS` that changes nothing, and answers the same marks. Only `memory()` never hears one twice, since it
   * can't fail, and it doesn't know one again: a store that is built on it has to.
   */
  finish(finish: StoreFinish, call: StoreCall): Promise<readonly string[]>;

  /** Lets places live on, at most 100 in one call. Answers which of them were gone, by their position in the list. */
  renew(renew: StoreRenew, call: StoreCall): Promise<readonly number[]>;

  /**
   * For a RATE without a `block` only. Nothing passes for so long, and then one request after the other, also when
   * costs were given back meanwhile. Never shortens a pause. When the store's clock goes back, the end of the pause
   * goes with it.
   *
   * The same `process` and `number` again within `REMEMBER_CALLS_MS` changes nothing, also when the pause is over or was
   * forgotten by a reset meanwhile.
   */
  pause(pause: StorePause, call: StoreCall): Promise<void>;

  /**
   * What a check would answer, for 1 to 100 limits in one call. Changes nothing, though a look with more than 0 in
   * `waitedMs` may change whose turn it is. When the clock went back, it keeps what that has moved, as a check does, but
   * for a quota: who waits only looks, and would find the whole time again at each look. Whether a store that has failed
   * can count again is found out with a check, since one that can't write may still read.
   */
  inspect(limits: readonly StoreLimit[], call: StoreCall): Promise<readonly StoreLimitAnswer[]>;

  /**
   * Forgets what is used at these limits, also a pause, a block with those before it, and places of FAILURES that have
   * ended and that no check has counted yet. Leaves places alone whose work runs. Answers whether there was anything to
   * forget. No check that comes meanwhile begins a new block: a store that can't do it in one step forgets the block
   * last.
   *
   * The same `process` and `number` again within `REMEMBER_CALLS_MS` answers the same and forgets nothing, since others
   * may have come in between.
   */
  reset(reset: StoreReset, call: StoreCall): Promise<boolean>;

  /**
   * Which counts these are, when two stores can keep the same ones, such as two on one client: that client, and the name
   * under which they are kept there. Two limiters of one name can't both use them. Default: this store alone.
   */
  keptIn?(): { readonly client: object; readonly name: string };

  /**
   * What an app should know about the store, one sentence for each thing, such as that it came back without its counts.
   * Asked after the next answer when a limiter is new or the store was away, and then all of its limiters hear it. No
   * request waits for it, so it has no deadline. After a `NoConnection` it is asked again.
   */
  findNotices?(): Promise<readonly string[]>;

  /** Called once, before anything else, by the first limiter: for a store that finds out by itself what an app should know. */
  onNotice?(tell: StoreNotice): void;
}

/** Known to every copy of this package, since a store can bring one of its own. */
const isNoConnection = Symbol.for("limitwell.NoConnection");

/**
 * Thrown by a store that has lost its connection: the limiter then leaves it alone at once, and looks soon and then less
 * and less often whether it is back, at least once a second. After any other error it leaves the store alone when 5 of
 * the last 10 calls failed, and looks every 5 seconds.
 */
export class NoConnection extends Error {
  override readonly name = "NoConnection";

  get [isNoConnection](): true {
    return true;
  }

  static override [Symbol.hasInstance](error: unknown): boolean {
    // biome-ignore lint/complexity/noThisInStatic: a class that extends this one asks here too, and knows only its own.
    if (this !== NoConnection) return super[Symbol.hasInstance](error);
    return typeof error === "object" && error !== null && isNoConnection in error;
  }
}
