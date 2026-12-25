import type { StoreLimit } from "../stores/store.js";
import { countsUntil } from "./charge-list.js";
import { addCharge, chargedUnits, listCharges, removeCharge } from "./charges.js";
import type { Count } from "./count.js";
import { msFor, unitsIn } from "./level.js";
import type { Mark } from "./mark.js";

export interface CorrectedCharge {
  readonly count: Count;
  /** For the next correction of the same charge. */
  readonly mark: Mark;
}

/** Changes a charge by so many units, up or down, after its real cost is known. */
export function correctCharge(
  count: Count,
  limit: StoreLimit,
  mark: Mark,
  change: number,
): CorrectedCharge {
  return change > 0 ? addUnits(count, limit, mark, change) : giveBack(count, mark, -change);
}

function addUnits(count: Count, limit: StoreLimit, mark: Mark, units: number): CorrectedCharge {
  const { at, charges, microsecondsPerUnit } = count;
  const newest = charges === undefined ? 0 : countsUntil(at, limit);
  // The charge counts no longer, or the clock went back and nobody can tell which one it was: these count from now.
  const isNew = mark.countsUntil <= at || mark.countsUntil > newest;
  const end = isNew ? newest : mark.countsUntil;
  const atMost = isNew ? 0 : mark.atMost;
  // A level that begins now is made of everything that still counts.
  const ownBefore = charges !== undefined && count.used === 0 ? atMost : undrainedNow(count, mark);
  if (charges !== undefined) count.charges = addCharge(charges, units, end);
  const used = usedAfterAdding(count, limit, units);
  return {
    count: { ...count, used },
    mark: {
      drainedAt: at + msFor(used, microsecondsPerUnit),
      undrained: ownBefore + units,
      countsUntil: end,
      atMost: atMost + units,
    },
  };
}

function usedAfterAdding(count: Count, limit: StoreLimit, units: number): number {
  const { at, used, charges, microsecondsPerUnit } = count;
  if (charges === undefined || used > 0) return used + units;
  // Beyond the limit, so from now on it is paid back at the pace.
  if (chargedUnits(charges) <= limit.size) return 0;
  return listCharges(charges).usedAtPace(at, limit.countsForMs, microsecondsPerUnit);
}

function giveBack(count: Count, mark: Mark, units: number): CorrectedCharge {
  const { charges, microsecondsPerUnit } = count;
  if (charges !== undefined)
    count.charges = removeCharge(charges, Math.min(units, mark.atMost), mark.countsUntil);
  const used = Math.max(0, count.used - Math.min(units, undrainedNow(count, mark)));
  return {
    count: { ...count, used },
    mark: {
      ...mark,
      // So much less can be given back the next time, or it would come off somebody else's charge.
      drainedAt: Math.max(0, mark.drainedAt - msFor(units, microsecondsPerUnit)),
      undrained: Math.max(0, mark.undrained - units),
      atMost: Math.max(0, mark.atMost - units),
    },
  };
}

/** What has drained by itself can't be given back once more. */
function undrainedNow({ at, microsecondsPerUnit }: Count, { drainedAt, undrained }: Mark): number {
  return Math.min(undrained, Math.max(0, unitsIn(drainedAt - at, microsecondsPerUnit)));
}
