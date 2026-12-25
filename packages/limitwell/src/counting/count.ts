import { LimitKind } from "../limits/limit.js";
import { NEVER, type StoreLimit, type StoreLimitAnswer } from "../stores/store.js";
import { type Block, beginBlock, blockNow, blockSeen } from "./block.js";
import { countsUntil } from "./charge-list.js";
import {
  addCharge,
  type Charges,
  chargedUnits,
  lastEnd,
  listCharges,
  moveCharges,
  NO_CHARGES,
  waitForChargesMs,
} from "./charges.js";
import {
  type Draining,
  drainMs,
  type Level,
  levelInPause,
  levelNow,
  moveInPlace,
  usedLater,
  waitForUnitsMs,
} from "./level.js";
import { type Mark, writeMark } from "./mark.js";
import { markPeriod, type Period, periodEndMs, periodNow, periodSeen } from "./period.js";

/** What is counted for one caller at one limit. There can be very many, so it is a single object for most of them. */
export interface Count extends Draining {
  /** The size of the limit that asked last. */
  size: number;
  /** Only at a limit that counts exactly. */
  charges: Charges | undefined;
  /** Absent when it would have nothing in it, as for most callers. */
  extras: Extras | undefined;
}

interface Extras {
  /** Nothing passes before this moment. */
  readonly pausedUntil: number | undefined;
  /** The units of each place that is open. */
  readonly places: Map<string, number> | undefined;
  readonly openUnits: number;
  /** Only at a quota, where nothing else is counted. */
  readonly period: Period | undefined;
  /** Only while a block is remembered. */
  readonly block: Block | undefined;
}

const NO_EXTRAS: Extras = {
  pausedUntil: undefined,
  places: undefined,
  openUnits: 0,
  period: undefined,
  block: undefined,
};

/** Sums of fractions are a little off, so a difference below this is none. */
const ROUNDING = 1e-9;

/**
 * The count as a request finds it now, which ends a pause that is over. It is a copy, so nothing is written by reading it,
 * and what follows changes the copy itself.
 */
export function countNow(stored: Count | undefined, limit: StoreLimit, now: number): Count {
  if (stored === undefined || limit.kind === LimitKind.QUOTA) return beginCount(stored, limit, now);
  return moveCount(stored, levelNow(readLevel(stored), now, limit), limit);
}

/** The count as a correction finds it. It leaves a pause to the next request, as if it had come during the pause. */
export function countForCorrection(
  stored: Count | undefined,
  limit: StoreLimit,
  now: number,
): Count {
  if (stored === undefined || limit.kind === LimitKind.QUOTA) return beginCount(stored, limit, now);
  return moveCount(stored, levelInPause(readLevel(stored), now, limit), limit);
}

/** Of a quota everything begins with its period. */
function beginCount(stored: Count | undefined, limit: StoreLimit, now: number): Count {
  const count = emptyCount(limit, now);
  if (limit.kind !== LimitKind.QUOTA) return count;
  return setPeriod(count, periodNow(stored?.extras?.period, limit, now));
}

/** The count at the moment to which its level was moved. */
function moveCount(stored: Count, level: Level, limit: StoreLimit): Count {
  const { at, used, microsecondsPerUnit, pausedUntil } = level;
  const { size } = limit;
  const charges = moveCharges(stored.charges ?? emptyCharges(limit), at, limit);
  // A list moves where it stands, also for somebody who only looks, and so does a single request.
  stored.charges = charges;
  const moved: Count = { at, used, microsecondsPerUnit, size, charges, extras: undefined };
  if (stored.extras === undefined) return moved;
  const { places, openUnits, block } = stored.extras;
  const blockLeft = block === undefined ? undefined : blockNow(block, stored.at, at);
  return setExtras(moved, { pausedUntil, places, openUnits, period: undefined, block: blockLeft });
}

export function emptyCount(
  limit: Pick<StoreLimit, "microsecondsPerUnit" | "size" | "countsForMs">,
  now: number,
): Count {
  return {
    at: now,
    used: 0,
    microsecondsPerUnit: limit.microsecondsPerUnit,
    size: limit.size,
    charges: emptyCharges(limit),
    extras: undefined,
  };
}

function readExtras({ extras }: Count): Extras {
  return extras ?? NO_EXTRAS;
}

/** Changes them in the count itself. */
function setExtras(count: Count, extras: Extras): Count {
  const { pausedUntil, places, period, block } = extras;
  const isNeeded = (pausedUntil ?? places ?? period ?? block) !== undefined;
  count.extras = isNeeded ? extras : undefined;
  return count;
}

export function readLevel({ at, used, microsecondsPerUnit, extras }: Count): Level {
  return { at, used, microsecondsPerUnit, pausedUntil: extras?.pausedUntil };
}

function emptyCharges({ countsForMs }: Pick<StoreLimit, "countsForMs">): Charges | undefined {
  return countsForMs > 0 ? NO_CHARGES : undefined;
}

/** What is used, without the places that are open. */
export function usedUnits({ used, charges, extras }: Count): number {
  const period = extras?.period;
  return period === undefined ? Math.max(used, chargedUnits(charges)) : period.used;
}

export function openUnits({ extras }: Count): number {
  return extras?.openUnits ?? 0;
}

/** How long until nothing of it is used any more. */
function endMs(count: Count): number {
  const { at, charges, size, extras } = count;
  if (extras?.period !== undefined) return periodEndMs(extras.period, at);
  return Math.max((lastEnd(charges) ?? at) - at, drainMs(readLevel(count), size));
}

/** How long until nothing of it has to be remembered any more. */
export function keptForMs(count: Count): number {
  const block = count.extras?.block;
  return block === undefined ? endMs(count) : Math.max(endMs(count), block.forgetAt - count.at);
}

/** 0 when there is room, and `undefined` when only open places are in the way. */
export function waitForRoom(count: Count, limit: StoreLimit): StoreLimitAnswer["waitMs"] {
  if (limit.units > limit.size) return NEVER;
  const used = usedUnits(count);
  const mustWait = isPaused(count) || isBlocked(count, limit);
  if (!mustWait && fitsBeside(used + openUnits(count), limit)) return 0;
  if (!mustWait && fitsBeside(used, limit)) return undefined;
  return Math.ceil(Math.max(waitForUseMs(count, limit), blockedForMs(count, limit)));
}

/** Do the units of a request fit beside so many that are used? */
function fitsBeside(used: number, { units, size }: Pick<StoreLimit, "units" | "size">): boolean {
  return used + units - size <= ROUNDING;
}

/** How long until the units fit beside what is used, or a pause is over. */
function waitForUseMs(count: Count, limit: StoreLimit): number {
  const { at, used, charges, extras } = count;
  if (extras?.period !== undefined) return periodEndMs(extras.period, at);
  return Math.max(
    waitForUnitsMs(readLevel(count), used + limit.units - limit.size),
    waitForChargesMs(charges, chargedUnits(charges) + limit.units - limit.size, at),
  );
}

function isPaused({ extras }: Count): boolean {
  return extras?.pausedUntil !== undefined;
}

/** A limit that no longer blocks, or not while it only watches, has nothing to do with a block that is still there. */
function blockedForMs({ at, extras }: Count, limit: StoreLimit): number {
  if (extras?.block === undefined || limit.block === undefined) return 0;
  return Math.max(0, extras.block.until - at);
}

function isBlocked(count: Count, limit: StoreLimit): boolean {
  return blockedForMs(count, limit) > 0;
}

/** How many whole units are left beside what is used and what is open. */
export function leftOver(count: Count, { size }: StoreLimit): number {
  return Math.max(0, Math.floor(size - usedUnits(count) - openUnits(count) + ROUNDING));
}

export function fullAgainMs(count: Count, limit: StoreLimit): number {
  return Math.ceil(Math.max(endMs(count), blockedForMs(count, limit)));
}

/** What the store answers about a limit, from the count as it stands after the check. */
export function describeCount(
  count: Count,
  limit: StoreLimit,
  waitMs: StoreLimitAnswer["waitMs"],
  charged: boolean,
  mark = "",
): StoreLimitAnswer {
  const room = waitMs === 0;
  const left = isPaused(count) || isBlocked(count, limit) ? 0 : leftOver(count, limit);
  const againMs = limit.kind === LimitKind.CONCURRENCY ? 0 : fullAgainMs(count, limit);
  // Written out, since every request comes by here, and objects that are put together cost several times as much.
  if (waitMs === undefined) return { room, charged, left, fullAgainMs: againMs, mark };
  if (room || !limit.tellFrees) return { room, charged, left, waitMs, fullAgainMs: againMs, mark };
  const frees = count.charges === undefined ? [] : listCharges(count.charges).frees(count.at);
  return { room, charged, left, waitMs, fullAgainMs: againMs, mark, frees };
}

/** What a correction of this charge will have to know. */
export function newMark(count: Count, limit: StoreLimit): string {
  const { at, charges, size, extras } = count;
  if (extras?.period !== undefined) return markPeriod(extras.period, limit.units, at);
  const mark: Mark = {
    drainedAt: at + drainMs(readLevel(count), size),
    undrained: limit.units,
    countsUntil: charges === undefined ? 0 : countsUntil(at, limit),
    atMost: limit.units,
  };
  return writeMark(mark);
}

/** Counts units that are used from now on, in the count itself: a request that passes, or a failure. */
export function charge(count: Count, limit: StoreLimit, units: number): Count {
  const { charges, extras } = count;
  if (extras?.period !== undefined) {
    const { period } = extras;
    count.extras = { ...extras, period: { ...period, used: period.used + units } };
    return count;
  }
  if (units > 0 && charges !== undefined)
    count.charges = addCharge(charges, units, countsUntil(count.at, limit));
  // Beside charges that count exactly there is a level only while something is paid back.
  if (charges !== undefined && count.used === 0) return count;
  count.used += units;
  count.microsecondsPerUnit = limit.microsecondsPerUnit;
  return count;
}

/** Nothing but requests to look at: no pause, no block, and no clock that was set back. */
export function isPlain({ at, extras }: Count, now: number): boolean {
  return extras === undefined && now >= at;
}

/** Is there room in a plain count? */
export function hasRoom(count: Count, limit: StoreLimit, now: number): boolean {
  count.charges = moveCharges(count.charges, now, limit);
  return fitsBeside(Math.max(usedLater(count, now), chargedUnits(count.charges)), limit);
}

/** Counts a request that has room in a plain count, where it stands. */
export function chargeInPlace(count: Count, limit: StoreLimit, now: number): void {
  moveInPlace(count, now, limit);
  count.size = limit.size;
  charge(count, limit, limit.units);
}

export function openPlace(count: Count, place: string, units: number): Count {
  if (units === 0) return count;
  const extras = readExtras(count);
  const places = extras.places ?? new Map<string, number>();
  // It was put back before its own check arrived.
  if (places.has(place)) return count;
  places.set(place, units);
  return setExtras(count, { ...extras, places, openUnits: extras.openUnits + units });
}

/** Nothing when there is no such place, because it has ended already. */
export function endPlace(count: Count, place: string): Count | undefined {
  const extras = readExtras(count);
  const { places } = extras;
  const units = places?.get(place);
  if (units === undefined) return undefined;
  places?.delete(place);
  // Parts of a unit leave a rest when they are taken off again, and it would stay for good.
  if (places?.size === 0) return setExtras(count, { ...extras, places: undefined, openUnits: 0 });
  return setExtras(count, { ...extras, openUnits: extras.openUnits - units });
}

export function pauseCount(count: Count, ms: number): Count {
  const extras = readExtras(count);
  const pausedUntil = Math.max(extras.pausedUntil ?? 0, count.at + ms);
  return setExtras(count, { ...extras, pausedUntil });
}

/** Does a check begin a block that was told to wait so long? */
export function beginsBlock(
  count: Count,
  limit: StoreLimit,
  waitMs: StoreLimitAnswer["waitMs"],
): boolean {
  if (limit.block === undefined || isPaused(count) || isBlocked(count, limit)) return false;
  return typeof waitMs === "number" && waitMs > 0;
}

/** Counts attempts that have failed. The one after which no other fits begins a block. */
export function countFailure(count: Count, limit: StoreLimit, units: number): Count {
  const failed = charge(count, limit, units);
  if (limit.block === undefined || isBlocked(failed, limit)) return failed;
  const isRoomLeft = fitsBeside(usedUnits(failed), { units: 1, size: limit.size });
  return isRoomLeft ? failed : keepOut(failed, limit);
}

/** Keeps everybody out from now on, at a limit that blocks. */
export function keepOut(count: Count, limit: StoreLimit): Count {
  if (limit.block === undefined) return count;
  const { at, extras } = count;
  return setBlock(count, beginBlock(extras?.block, limit.block, at, endMs(count)));
}

/** The count with the block that another store has told of, or without one when it told of none. */
export function takeOverBlock(count: Count, limit: StoreLimit, until: number | undefined): Count {
  const isBlocked = limit.block !== undefined && until !== undefined;
  return setBlock(count, isBlocked ? blockSeen(limit.block, until) : undefined);
}

/** A quota as another store has told of it. When it says that nothing is left, more than the size may be used. */
export function takeOverQuota(
  known: Count | undefined,
  limit: StoreLimit,
  { left, endsAbout }: { readonly left: number; readonly endsAbout: number },
  now: number,
): Count {
  const period = periodSeen(limit, limit.size - left, endsAbout, now);
  if (period === undefined) return emptyCount(limit, now);
  const isKnown = left === 0 && known?.extras?.period?.endsAt === period.endsAt;
  const used = isKnown ? Math.max(period.used, usedUnits(known)) : period.used;
  return setPeriod(emptyCount(limit, now), { ...period, used });
}

/** A quota of which so much more is used than was known, or less. Nothing when it counts no such period. */
export function correctQuotaSeen(
  known: Count | undefined,
  limit: StoreLimit,
  change: number,
  now: number,
): Count | undefined {
  const period = known?.extras?.period;
  if (period === undefined || period.endsAt !== limit.periods?.[2] || period.endsAt <= now)
    return undefined;
  const used = Math.max(0, period.used + change);
  return setPeriod(emptyCount(limit, now), { ...period, used });
}

export function setPeriod(count: Count, period: Period): Count {
  return setExtras(count, { ...readExtras(count), period });
}

function setBlock(count: Count, block: Block | undefined): Count {
  return setExtras(count, { ...readExtras(count), block });
}

/** The count without anything that is used, also without its blocks. Open places stay. */
export function clearCount({ at, extras }: Count, limit: StoreLimit): Count {
  const { places, openUnits } = extras ?? NO_EXTRAS;
  return setExtras(emptyCount(limit, at), { ...NO_EXTRAS, places, openUnits });
}

export function isUsed(count: Count): boolean {
  return usedUnits(count) > 0 || isPaused(count) || count.extras?.block !== undefined;
}
