import type { StoreLimit } from "../stores/store.js";
import { ChargeList, countsUntil } from "./charge-list.js";

/**
 * What was charged during the last period, at a limit that counts exactly. Many callers come only once, and there can be
 * very many of them. So while there is nothing but one request of one unit, this is the time until when it counts, and no
 * list. It is 0 while there is none.
 */
export type Charges = number | ChargeList;

export const NO_CHARGES = 0;

export function addCharge(charges: Charges, units: number, end: number): Charges {
  if (charges === NO_CHARGES && units === 1) return end;
  const list = listCharges(charges);
  list.add(units, end);
  return list;
}

/** Takes units off those that count until `end`, and at most what is there. */
export function removeCharge(charges: Charges, units: number, end: number): Charges {
  const list = listCharges(charges);
  list.remove(units, end);
  return list;
}

/** Forgets what no longer counts. When the clock went back, still nothing counts for longer than a period from now. */
export function moveCharges<T extends Charges | undefined>(
  charges: T,
  now: number,
  limit: StoreLimit,
): T | Charges {
  if (charges === undefined) return charges;
  if (typeof charges === "number")
    return charges <= now ? NO_CHARGES : Math.min(charges, countsUntil(now, limit));
  charges.moveTo(now, limit);
  return charges;
}

export function chargedUnits(charges: Charges | undefined): number {
  if (charges === undefined) return 0;
  if (typeof charges === "number") return charges === NO_CHARGES ? 0 : 1;
  return charges.total;
}

/** When the last of them stops counting. */
export function lastEnd(charges: Charges | undefined): number | undefined {
  if (charges === undefined) return undefined;
  if (typeof charges === "number") return charges === NO_CHARGES ? undefined : charges;
  return charges.end;
}

/** How long until so many of the units have stopped counting. */
export function waitForChargesMs(charges: Charges | undefined, units: number, now: number): number {
  if (charges === undefined || charges === NO_CHARGES || units <= 0) return 0;
  return typeof charges === "number" ? charges - now : charges.waitForUnitsMs(units, now);
}

/** For all that is asked more rarely. */
export function listCharges(charges: Charges): ChargeList {
  if (typeof charges !== "number") return charges;
  const list = new ChargeList();
  if (charges !== NO_CHARGES) list.add(1, charges);
  return list;
}
