import type { StoreLimit } from "../stores/store.js";

/** Units that drain at an even pace, as they were at one moment. */
export interface Draining {
  at: number;
  used: number;
  microsecondsPerUnit: number;
}

/** The same, with the pause of whoever may have one. */
export interface Level extends Readonly<Draining> {
  /** Nothing passes before this moment. */
  readonly pausedUntil: number | undefined;
}

function emptyLevel(now: number, limit: StoreLimit): Level {
  return {
    at: now,
    used: 0,
    microsecondsPerUnit: limit.microsecondsPerUnit,
    pausedUntil: undefined,
  };
}

/** Moves a level without a pause to a later moment, where it stands. From then on it drains at the pace of this limit. */
export function moveInPlace(level: Draining, now: number, limit: StoreLimit): void {
  level.used = usedLater(level, now);
  level.at = now;
  level.microsecondsPerUnit = limit.microsecondsPerUnit;
}

/** The level at a later moment, or at an earlier one when the clock was set back. */
export function levelNow(stored: Level, now: number, limit: StoreLimit): Level {
  return drain(endPause(turnBack(stored, now), now, limit), now, limit);
}

/** The same, but a pause that is over stays there for the next request to end. */
export function levelInPause(stored: Level, now: number, limit: StoreLimit): Level {
  return drain(turnBack(stored, now), now, limit);
}

/** What of it is still used at a later moment. */
export function usedLater({ at, used, microsecondsPerUnit }: Draining, now: number): number {
  return used > 0 ? Math.max(0, used - unitsIn(now - at, microsecondsPerUnit)) : 0;
}

function drain(level: Level, now: number, limit: StoreLimit): Level {
  const { microsecondsPerUnit, pausedUntil } = level;
  const left = usedLater(level, now);
  if (left === 0 && pausedUntil === undefined) return emptyLevel(now, limit);
  return { at: now, used: left, microsecondsPerUnit, pausedUntil };
}

/** The clock went back: the level goes on from now, and the end of a pause goes with it. */
function turnBack(level: Level, now: number): Level {
  if (now >= level.at) return level;
  const { pausedUntil } = level;
  return {
    ...level,
    at: now,
    pausedUntil: pausedUntil === undefined ? undefined : pausedUntil - (level.at - now),
  };
}

/** After a pause there is room for one request, and then for one after the other. */
function endPause(level: Level, now: number, limit: StoreLimit): Level {
  const { at, used, microsecondsPerUnit, pausedUntil } = level;
  if (pausedUntil === undefined || pausedUntil > now) return level;
  const left = used - unitsIn(pausedUntil - at, microsecondsPerUnit);
  return {
    at: pausedUntil,
    used: Math.max(left, limit.size - Math.max(1, limit.units)),
    microsecondsPerUnit,
    pausedUntil: undefined,
  };
}

/** How long until nothing is used any more, for a limit of this size. */
export function drainMs(level: Level, size: number): number {
  const { at, used, microsecondsPerUnit, pausedUntil } = level;
  const usedMs = msFor(used, microsecondsPerUnit);
  if (pausedUntil === undefined) return usedMs;
  return Math.max(usedMs, pausedUntil - at + msFor(Math.max(0, size - 1), microsecondsPerUnit));
}

/** How long until so many units have drained, and a pause is over. */
export function waitForUnitsMs(level: Level, units: number): number {
  const { at, pausedUntil = at } = level;
  return Math.max(msFor(units, level.microsecondsPerUnit), pausedUntil - at);
}

export function msFor(units: number, microsecondsPerUnit: number): number {
  return (units * microsecondsPerUnit) / 1000;
}

export function unitsIn(ms: number, microsecondsPerUnit: number): number {
  return (ms * 1000) / microsecondsPerUnit;
}
